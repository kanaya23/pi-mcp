import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import type { ActivityEntry, ActivityOutcome } from "../shared/types";
import { Config } from "./config";
import { FlightRecorder } from "./flight_recorder";
import { OAuthStore } from "./oauth";
import { ApprovalManager, evaluateToolCall } from "./security";
import { SkillRegistry } from "./skills";
import { PiToolset, type ToolResult } from "./tools";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_VERSION = "2.4.0";

function tsNow(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

function summarizeArgs(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "bash") {
    if (Array.isArray(args.commands) && args.commands.length > 0) {
      return `[${args.commands.length} cmds] ${String(args.commands[0] ?? "").slice(0, 80)}`;
    }
    return String(args.command ?? "").slice(0, 100);
  }
  if (toolName === "parallel") {
    const count = Array.isArray(args.calls) ? args.calls.length : 0;
    return `${count} parallel calls`;
  }
  if (toolName === "skill") return `/${String(args.name ?? "").replace(/^skill:\s*/i, "").replace(/^\/+/, "")}`;
  if (toolName === "task") return `${String(args.action ?? "list")}${args.id ? ` ${String(args.id)}` : ""}`;
  if (toolName === "establish") return "Initialize AGY context & skills";
  if (args.path) return String(args.path);
  if (args.pattern) return String(args.pattern);
  return JSON.stringify(args).slice(0, 90);
}

function parseBasicAuth(authHeader: string): [string, string] | null {
  if (!authHeader.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf-8");
    const idx = decoded.indexOf(":");
    if (idx < 0) return null;
    return [decoded.slice(0, idx), decoded.slice(idx + 1)];
  } catch {
    return null;
  }
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => resolve(Buffer.concat(chunks)));
    req.on("aborted", () => resolve(Buffer.concat(chunks)));
  });
}

export class PiMCPServer {
  public readonly config: Config;
  public readonly oauth: OAuthStore;
  public readonly skills: SkillRegistry;
  public readonly toolset: PiToolset;
  public readonly approvals: ApprovalManager;

  public workspaceEpoch = 1;
  public sessionEstablished = false;
  public readonly recorder?: FlightRecorder;
  private readonly sessions = new Set<string>();
  private readonly sseStreams = new Set<http.ServerResponse>();
  private readonly sessionAllowedDirs = new Set<string>();
  private readonly sessionCreatedFiles = new Set<string>();
  private readonly activities: ActivityEntry[] = [];
  private readonly httpServer: http.Server;
  private readonly onActivityChange?: () => void;

  constructor(opts: {
    config: Config;
    skills: SkillRegistry;
    approvals: ApprovalManager;
    recorder?: FlightRecorder;
    onActivityChange?: () => void;
  }) {
    this.config = opts.config;
    this.skills = opts.skills;
    this.approvals = opts.approvals;
    this.recorder = opts.recorder;
    this.oauth = new OAuthStore(this.config);
    this.toolset = new PiToolset(this.config, this.skills, this.recorder, opts.onActivityChange);
    this.onActivityChange = opts.onActivityChange;

    this.httpServer = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          this._sendJson(req, res, 500, {
            error: "internal_error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      });
    });

    // Suppress benign client aborts / TCP resets (Tailscale Funnel keep-alive drops)
    this.httpServer.on("connection", (socket) => {
      socket.on("error", () => undefined);
    });
    this.httpServer.on("clientError", (_err, socket) => {
      if (!socket.destroyed) {
        socket.destroy();
      }
    });
  }

  public start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const onErr = (err: Error) => reject(err);
      this.httpServer.once("error", onErr);
      this.httpServer.listen(this.config.port, this.config.host, () => {
        this.httpServer.off("error", onErr);
        const addr = this.httpServer.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : this.config.port;
        this.config.port = boundPort;
        resolve(boundPort);
      });
    });
  }

  public stop(): Promise<void> {
    this.toolset.killAllTasks();
    this.approvals.cancelAll("Pi-MCP Mediator stopped.");
    this.sseStreams.clear();
    return new Promise((resolve) => {
      this.httpServer.close(() => resolve());
      this.httpServer.closeAllConnections?.();
    });
  }

  public bumpWorkspaceEpoch(): number {
    this.workspaceEpoch += 1;
    this.sessionEstablished = false;
    this.sessionAllowedDirs.clear();
    this.sessionCreatedFiles.clear();
    return this.workspaceEpoch;
  }

  public resetSession(): number {
    this.workspaceEpoch += 1;
    this.sessionEstablished = false;
    this.sessionAllowedDirs.clear();
    this.sessionCreatedFiles.clear();
    this.activities.length = 0;
    this.onActivityChange?.();
    return this.workspaceEpoch;
  }

  public listActivities(): ActivityEntry[] {
    return [...this.activities];
  }

  public listAllowedDirs(): string[] {
    return Array.from(this.sessionAllowedDirs).sort();
  }

  public revokeAllowedDir(dir: string): void {
    const resolved = path.resolve(dir);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    for (const existing of Array.from(this.sessionAllowedDirs)) {
      const ek = process.platform === "win32" ? existing.toLowerCase() : existing;
      if (ek === key) {
        this.sessionAllowedDirs.delete(existing);
      }
    }
    this.onActivityChange?.();
  }

  public clearActivities(): void {
    this.activities.length = 0;
    this.onActivityChange?.();
  }

  private _recordActivity(entry: ActivityEntry): void {
    this.activities.unshift(entry);
    if (this.activities.length > 200) {
      this.activities.length = 200;
    }
    this.onActivityChange?.();
  }

  private _updateActivity(id: string, patch: Partial<ActivityEntry>): void {
    const found = this.activities.find((a) => a.id === id);
    if (found) {
      Object.assign(found, patch);
      this.onActivityChange?.();
    }
  }

  private _publicOrigin(req: http.IncomingMessage): string {
    if (this.config.publicUrl) {
      return this.config.publicUrl.replace(/\/+$/, "");
    }
    const xfProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() || "http";
    const xfHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
    const host = xfHost || req.headers.host || `${this.config.host}:${this.config.port}`;
    return `${xfProto}://${host}`;
  }

  private _corsHeaders(req: http.IncomingMessage): Record<string, string> {
    const origin = req.headers.origin || "*";
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, Accept",
      "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
      "Access-Control-Max-Age": "86400",
    };
  }

  private _sendBytes(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    body: Buffer | string,
    contentType: string,
    extraHeaders?: Record<string, string>,
  ): void {
    if (res.destroyed || res.writableEnded) return;
    const buf = typeof body === "string" ? Buffer.from(body, "utf-8") : body;
    const headers: Record<string, string> = {
      ...this._corsHeaders(req),
      "Content-Type": contentType,
      "Content-Length": String(buf.length),
      ...extraHeaders,
    };
    try {
      res.writeHead(status, headers);
      res.end(req.method === "HEAD" ? undefined : buf);
    } catch {
      // ignore client socket close
    }
  }

  private _sendJson(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    this._sendBytes(
      req,
      res,
      status,
      JSON.stringify(payload),
      "application/json; charset=utf-8",
      extraHeaders,
    );
  }

  private _requireAuth(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const authHeader = String(req.headers.authorization || "");
    if (this.oauth.validateBearer(authHeader)) {
      return true;
    }
    const origin = this._publicOrigin(req);
    const wwwAuth = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp:tools"`;
    this._sendJson(
      req,
      res,
      401,
      { error: "unauthorized", message: "Valid Bearer token required." },
      { "WWW-Authenticate": wwwAuth, Connection: "close" },
    );
    return false;
  }

  private async _handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.on("error", () => undefined);

    const parsed = new URL(req.url || "/", "http://localhost");
    const pathname = parsed.pathname;
    const origin = this._publicOrigin(req);

    if (req.method === "OPTIONS") {
      this._sendBytes(req, res, 204, Buffer.alloc(0), "text/plain");
      return;
    }

    if (req.method === "HEAD") {
      if (pathname === "/mcp") {
        if (!this.oauth.validateBearer(String(req.headers.authorization || ""))) {
          const wwwAuth = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp:tools"`;
          this._sendBytes(req, res, 401, Buffer.alloc(0), "application/json", {
            "WWW-Authenticate": wwwAuth,
          });
          return;
        }
        this._sendBytes(req, res, 200, Buffer.alloc(0), "application/json");
        return;
      }
      this._sendBytes(req, res, 200, Buffer.alloc(0), "text/plain");
      return;
    }

    if (req.method === "GET") {
      if (pathname === "/" || pathname === "/health") {
        this._sendJson(req, res, 200, {
          name: "pi-mcp",
          version: SERVER_VERSION,
          status: "ok",
          mcp_url: `${origin}/mcp`,
          auth_mode: this.config.authMode,
          security_mode: this.config.securityMode,
          unrestricted: this.config.unrestricted,
          workspace_epoch: this.workspaceEpoch,
          tools: this.toolset.listTools().map((t) => t.name),
          skills: this.skills.listSkills().map((s) => s.name),
        });
        return;
      }

      if (
        pathname === "/.well-known/oauth-protected-resource" ||
        pathname === "/.well-known/oauth-protected-resource/mcp"
      ) {
        this._sendJson(req, res, 200, this.oauth.protectedResourceMetadata(origin));
        return;
      }

      if (
        pathname === "/.well-known/oauth-authorization-server" ||
        pathname === "/.well-known/openid-configuration"
      ) {
        this._sendJson(req, res, 200, this.oauth.authorizationServerMetadata(origin));
        return;
      }

      if (pathname === "/oauth/authorize") {
        const qs: Record<string, string> = {};
        parsed.searchParams.forEach((v, k) => {
          qs[k] = v;
        });
        const page = this.oauth.renderConsentPage(qs);
        this._sendBytes(req, res, 200, page, "text/html; charset=utf-8");
        return;
      }

      if (pathname === "/mcp") {
        if (!this._requireAuth(req, res)) return;
        const accept = String(req.headers.accept || "");
        if (!accept.includes("text/event-stream")) {
          this._sendJson(req, res, 405, {
            error: "Use POST /mcp for JSON-RPC requests or Accept: text/event-stream for SSE.",
          });
          return;
        }
        res.writeHead(200, {
          ...this._corsHeaders(req),
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        this.sseStreams.add(res);
        const ping = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(ping);
            this.sseStreams.delete(res);
            return;
          }
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(ping);
            this.sseStreams.delete(res);
          }
        }, 15_000);
        ping.unref();
        const cleanupSse = () => {
          clearInterval(ping);
          this.sseStreams.delete(res);
        };
        req.on("close", cleanupSse);
        res.on("close", cleanupSse);
        res.on("error", cleanupSse);
        return;
      }

      this._sendJson(req, res, 404, { error: `Not found: ${pathname}` });
      return;
    }

    if (req.method === "DELETE") {
      if (pathname === "/mcp") {
        if (!this._requireAuth(req, res)) return;
        const sid = String(req.headers["mcp-session-id"] || "");
        if (sid) {
          this.sessions.delete(sid);
        }
        this._sendBytes(req, res, 204, Buffer.alloc(0), "text/plain");
        return;
      }
      this._sendJson(req, res, 404, { error: `Not found: ${pathname}` });
      return;
    }

    if (req.method === "POST") {
      if (pathname === "/oauth/register") {
        const raw = (await readRequestBody(req)).toString("utf-8") || "{}";
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          this._sendJson(req, res, 400, { error: "invalid_client_metadata" });
          return;
        }
        const reg = this.oauth.registerClient(body);
        this._sendJson(req, res, 201, reg);
        return;
      }

      if (pathname === "/oauth/authorize") {
        const raw = (await readRequestBody(req)).toString("utf-8");
        const sp = new URLSearchParams(raw);
        const form: Record<string, string> = {};
        sp.forEach((v, k) => {
          form[k] = v;
        });
        const redirectUri = form.redirect_uri || "";
        const state = form.state || "";
        const decision = form.decision || "deny";

        if (decision !== "approve") {
          if (redirectUri) {
            const loc = this.oauth.buildRedirectUrl(redirectUri, {
              error: "access_denied",
              state,
            });
            this._sendBytes(req, res, 302, Buffer.alloc(0), "text/plain", { Location: loc });
          } else {
            this._sendJson(req, res, 403, { error: "access_denied" });
          }
          return;
        }

        if (!this.oauth.verifyAdminPassword(form.password || "")) {
          const page = this.oauth.renderConsentPage(
            form,
            "Incorrect passphrase. Check Pi-MCP Settings.",
          );
          this._sendBytes(req, res, 200, page, "text/html; charset=utf-8");
          return;
        }

        const code = this.oauth.issueAuthCode(form);
        const loc = this.oauth.buildRedirectUrl(redirectUri, { code, state });
        this._sendBytes(req, res, 302, Buffer.alloc(0), "text/plain", { Location: loc });
        return;
      }

      if (pathname === "/oauth/token") {
        const raw = (await readRequestBody(req)).toString("utf-8");
        const ctype = String(req.headers["content-type"] || "");
        const form: Record<string, string> = {};
        if (ctype.includes("application/json")) {
          try {
            const parsedJson = JSON.parse(raw || "{}") as Record<string, unknown>;
            for (const [k, v] of Object.entries(parsedJson)) {
              form[k] = String(v);
            }
          } catch {
            // empty form
          }
        } else {
          const sp = new URLSearchParams(raw);
          sp.forEach((v, k) => {
            form[k] = v;
          });
        }
        const [status, payload] = this.oauth.exchangeToken(
          form,
          parseBasicAuth(String(req.headers.authorization || "")),
        );
        this._sendJson(req, res, status, payload, {
          "Cache-Control": "no-store",
          Pragma: "no-cache",
        });
        return;
      }

      if (pathname === "/mcp") {
        if (!this._requireAuth(req, res)) return;
        await this._handleMcpPost(req, res);
        return;
      }

      this._sendJson(req, res, 404, { error: `Not found: ${pathname}` });
      return;
    }

    this._sendJson(req, res, 405, { error: `Method not allowed: ${req.method}` });
  }

  private async _handleMcpPost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const raw = (await readRequestBody(req)).toString("utf-8");
    this.recorder?.boundary("http_ingress", {
      method: req.method,
      path: req.url,
      sessionId: req.headers["mcp-session-id"] || null,
      rawBody: raw,
    });

    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch (err: unknown) {
      const errBody = {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32700,
          message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
      this.recorder?.boundary("http_egress", { status: 400, payload: errBody });
      this._sendJson(req, res, 400, errBody);
      return;
    }

    if (Array.isArray(payload)) {
      const results = await Promise.all(
        payload.map((item) => this._dispatchRpc(item as Record<string, unknown>)),
      );
      const responses: unknown[] = [];
      const extraHeaders: Record<string, string> = {};
      for (const { response, headers } of results) {
        Object.assign(extraHeaders, headers);
        if (response !== null) responses.push(response);
      }
      if (responses.length === 0) {
        this.recorder?.boundary("http_egress", { status: 202, batchCount: payload.length });
        this._sendBytes(req, res, 202, Buffer.alloc(0), "text/plain", extraHeaders);
      } else {
        this.recorder?.boundary("http_egress", { status: 200, batchCount: responses.length });
        this._sendJson(req, res, 200, responses, extraHeaders);
      }
      return;
    }

    if (!payload || typeof payload !== "object") {
      const invalidBody = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
      this.recorder?.boundary("http_egress", { status: 400, payload: invalidBody });
      this._sendJson(req, res, 400, invalidBody);
      return;
    }

    const { response, headers } = await this._dispatchRpc(payload as Record<string, unknown>);
    if (response === null) {
      this.recorder?.boundary("http_egress", { status: 202 });
      this._sendBytes(req, res, 202, Buffer.alloc(0), "text/plain", headers);
    } else {
      this.recorder?.boundary("http_egress", { status: 200, payload: response });
      this._sendJson(req, res, 200, response, headers);
    }
  }

  private async _dispatchRpc(
    rpc: Record<string, unknown>,
  ): Promise<{ response: Record<string, unknown> | null; headers: Record<string, string> }> {
    const method = String(rpc.method || "");
    const params = (rpc.params && typeof rpc.params === "object" ? rpc.params : {}) as Record<string, unknown>;
    const reqId = rpc.id;
    const isNotification = !("id" in rpc);
    const headers: Record<string, string> = {};

    if (method === "notifications/initialized") {
      return { response: null, headers };
    }

    if (method === "ping") {
      return { response: { jsonrpc: "2.0", id: reqId, result: {} }, headers };
    }

    if (method === "initialize") {
      const clientVer = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVer)
        ? clientVer
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      const newSid = crypto.randomBytes(16).toString("hex");
      this.sessions.add(newSid);
      headers["Mcp-Session-Id"] = newSid;

      const result = {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: true },
          prompts: { listChanged: true },
          resources: { listChanged: false },
        },
        serverInfo: {
          name: "pi-mcp",
          version: SERVER_VERSION,
        },
        instructions: this.toolset.getSystemInstructions(),
      };
      return {
        response: isNotification ? null : { jsonrpc: "2.0", id: reqId, result },
        headers,
      };
    }

    if (method === "tools/list") {
      return {
        response: isNotification
          ? null
          : { jsonrpc: "2.0", id: reqId, result: { tools: this.toolset.listTools() } },
        headers,
      };
    }

    if (method === "tools/call") {
      const toolName = String(params.name || "");
      const toolArgs =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};

      // Explicit Session Establish Gate: stays established once `establish` succeeds
      // until New Session or workspace/boundary change resets `sessionEstablished`.
      if (toolName !== "establish" && !this.sessionEstablished) {
        const actId = crypto.randomBytes(6).toString("hex");
        const msg =
          `Session not established for current workspace (${this.config.rootDir}, epoch ${this.workspaceEpoch}). ` +
          "Call `establish` with `{}` first to receive Antigravity global directives, workspace context, and registered `/skill` CLI commands before calling any other tool.";
        this._recordActivity({
          id: actId,
          timestamp: tsNow(),
          toolName,
          summary: summarizeArgs(toolName, toolArgs),
          argsJson: JSON.stringify(toolArgs, null, 2),
          outcome: "blocked",
          durationMs: 0,
          detail: "Blocked until establish() runs for the current session.",
        });
        this.recorder?.trace("establish_gate_blocked", [toolName, toolArgs]);
        return {
          response: isNotification
            ? null
            : {
                jsonrpc: "2.0",
                id: reqId,
                result: {
                  isError: true,
                  content: [{ type: "text", text: msg }],
                },
              },
          headers,
        };
      }

      const meta =
        params._meta && typeof params._meta === "object"
          ? (params._meta as Record<string, unknown>)
          : undefined;
      const rawToken = meta?.progressToken;
      const progressToken =
        typeof rawToken === "string" || typeof rawToken === "number" ? rawToken : undefined;
      const stopHeartbeat = this._startProgressHeartbeat(progressToken, toolName);

      let result: ToolResult;
      try {
        result =
          toolName === "parallel"
            ? await this._executeParallelTool(toolArgs)
            : await this._executeSingleGatedTool(toolName, toolArgs);
      } finally {
        stopHeartbeat();
      }

      if (toolName === "establish" && !result.isError) {
        this.sessionEstablished = true;
      }

      return {
        response: isNotification ? null : { jsonrpc: "2.0", id: reqId, result },
        headers,
      };
    }

    if (method === "prompts/list") {
      this.skills.refresh(this.config.rootDir, this.config.includeGlobalAgentsSkills);
      const mutedSet = new Set(this.config.mutedSkills.map((s) => s.toLowerCase()));
      const prompts = [
        {
          name: "pi-harness",
          description: "Establish session context and load Antigravity directives.",
        },
        ...this.skills
          .listSkills()
          .filter((s) => !mutedSet.has(s.name.toLowerCase()))
          .map((s) => ({
            name: s.name,
            description: s.description || `Load /${s.name} CLI skill instructions`,
          })),
      ];
      return {
        response: isNotification ? null : { jsonrpc: "2.0", id: reqId, result: { prompts } },
        headers,
      };
    }

    if (method === "prompts/get") {
      const name = String(params.name || "");
      if (name === "pi-harness") {
        const result = {
          description: "Pi-MCP Antigravity local agent harness prompt",
          messages: [
            {
              role: "user",
              content: { type: "text", text: this.toolset.getSystemInstructions() },
            },
          ],
        };
        return {
          response: isNotification ? null : { jsonrpc: "2.0", id: reqId, result },
          headers,
        };
      }

      const skillDoc = this.skills.readSkill(name);
      if (skillDoc) {
        const result = {
          description: skillDoc.description || `Skill /${skillDoc.name}`,
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Activate the /${skillDoc.name} skill (from ${skillDoc.skillPath}). Follow these CLI-first instructions:\n\n${skillDoc.content}`,
              },
            },
          ],
        };
        return {
          response: isNotification ? null : { jsonrpc: "2.0", id: reqId, result },
          headers,
        };
      }

      return {
        response: isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id: reqId,
              error: { code: -32602, message: `Unknown prompt: ${name}` },
            },
        headers,
      };
    }

    if (method === "resources/list") {
      return {
        response: isNotification ? null : { jsonrpc: "2.0", id: reqId, result: { resources: [] } },
        headers,
      };
    }

    if (isNotification) {
      return { response: null, headers };
    }

    return {
      response: {
        jsonrpc: "2.0",
        id: reqId,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
      headers,
    };
  }

  private _startProgressHeartbeat(
    progressToken: string | number | undefined,
    label: string,
  ): () => void {
    if (progressToken === undefined || progressToken === "") {
      return () => undefined;
    }
    let progress = 0;
    const timer = setInterval(() => {
      if (this.sseStreams.size === 0) return;
      progress += 1;
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken,
          progress,
          message: `Pi-MCP running ${label} (${progress * 10}s)...`,
        },
      });
      const frame = `event: message\ndata: ${payload}\n\n`;
      for (const stream of this.sseStreams) {
        if (stream.destroyed || stream.writableEnded) {
          this.sseStreams.delete(stream);
          continue;
        }
        try {
          stream.write(frame);
        } catch {
          this.sseStreams.delete(stream);
        }
      }
    }, 10_000);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  private async _executeSingleGatedTool(
    toolName: string,
    toolArgs: Record<string, unknown>,
  ): Promise<ToolResult> {
    const actId = crypto.randomBytes(6).toString("hex");
    const started = Date.now();
    const summary = summarizeArgs(toolName, toolArgs);

    this._recordActivity({
      id: actId,
      timestamp: tsNow(),
      toolName,
      summary,
      argsJson: JSON.stringify(toolArgs, null, 2),
      outcome: "pending",
    });

    const evaluation = evaluateToolCall(toolName, toolArgs, {
      securityMode: this.config.securityMode,
      rootDir: this.config.rootDir,
      unrestricted: this.config.unrestricted,
      sessionAllowedDirs: this.sessionAllowedDirs,
      sessionCreatedFiles: this.sessionCreatedFiles,
    });
    this.recorder?.boundary("security_gate", {
      toolName,
      action: evaluation.action,
      riskLevel: evaluation.riskLevel,
      reason: evaluation.reason,
      allowScopeDir: evaluation.allowScopeDir,
    });

    if (evaluation.action === "ask") {
      const decision = await this.approvals.requestApproval(
        toolName,
        toolArgs,
        evaluation.riskLevel || "review",
        evaluation.reason || "User confirmation required.",
        evaluation.summary || summary,
        90_000,
        evaluation.allowScopeDir,
      );
      if (!decision.approved) {
        const reasonMsg = decision.note
          ? `Denied by user in Pi-MCP Mediator: ${decision.note}`
          : "Denied by user in Pi-MCP Mediator.";
        this._updateActivity(actId, {
          outcome: "denied",
          durationMs: Date.now() - started,
          detail: reasonMsg,
        });
        this.recorder?.trace("tool_call", [toolName, toolArgs], "denied", reasonMsg);
        return {
          isError: true,
          content: [{ type: "text", text: reasonMsg }],
        };
      }
      if (decision.allowScopeDir) {
        this.sessionAllowedDirs.add(path.resolve(decision.allowScopeDir));
        this.onActivityChange?.();
      }
    }

    const result = await this.toolset.callTool(toolName, toolArgs, {
      workspaceEpoch: this.workspaceEpoch,
    });

    if (toolName === "write" && !result.isError) {
      try {
        const created = this.toolset.resolvePath(String(toolArgs.path ?? ""));
        const key = process.platform === "win32" ? created.toLowerCase() : created;
        this.sessionCreatedFiles.add(key);
      } catch {
        // ignore path resolution failures
      }
    }

    const outcome: ActivityOutcome = result.isError ? "error" : "ok";
    const firstText = result.content.find((c) => c.type === "text")?.text;
    this._updateActivity(actId, {
      outcome,
      durationMs: Date.now() - started,
      detail: firstText ? firstText.slice(0, 600) : undefined,
    });
    this.recorder?.trace("tool_call", [toolName, toolArgs], outcome, result.isError ? firstText : undefined);
    return result;
  }

  private async _executeParallelTool(args: Record<string, unknown>): Promise<ToolResult> {
    const rawCalls = Array.isArray(args.calls) ? args.calls : [];
    if (rawCalls.length === 0) {
      return {
        isError: true,
        content: [{ type: "text", text: "`calls` must be a non-empty array of tool calls." }],
      };
    }
    if (rawCalls.length > 20) {
      return {
        isError: true,
        content: [{ type: "text", text: "`calls` supports at most 20 items per batch." }],
      };
    }

    const maxConc = Math.min(20, Math.max(1, Number(args.max_concurrency ?? 8) || 8));
    const startedBatch = Date.now();
    const results: Array<{
      name: string;
      elapsedMs: number;
      result: ToolResult;
    }> = new Array(rawCalls.length);

    let cursor = 0;
    const worker = async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= rawCalls.length) return;

        const rawItem = rawCalls[idx];
        const item =
          rawItem && typeof rawItem === "object"
            ? (rawItem as Record<string, unknown>)
            : {};
        const childName = String(item.name || "");
        const childArgs =
          item.arguments && typeof item.arguments === "object"
            ? (item.arguments as Record<string, unknown>)
            : {};
        const itemStart = Date.now();

        if (!childName || childName === "parallel" || childName === "establish") {
          results[idx] = {
            name: childName || "unknown",
            elapsedMs: Date.now() - itemStart,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Tool '${childName || "unknown"}' cannot be nested inside \`parallel\`.`,
                },
              ],
            },
          };
          continue;
        }

        const res = await this._executeSingleGatedTool(childName, childArgs);
        results[idx] = {
          name: childName,
          elapsedMs: Date.now() - itemStart,
          result: res,
        };
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(maxConc, rawCalls.length) }, () => worker()),
    );

    const totalMs = Date.now() - startedBatch;
    const anyError = results.some((r) => r.result.isError);
    const outContent: ToolResult["content"] = [];
    const textSections: string[] = [
      `Parallel batch completed: ${results.length} calls in ${totalMs}ms (max_concurrency=${maxConc})`,
    ];

    for (let i = 0; i < results.length; i += 1) {
      const r = results[i];
      const tag = r.result.isError ? "ERR" : "OK";
      const texts = r.result.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      textSections.push(`[${i + 1}/${results.length}] ${r.name} (${tag}, ${r.elapsedMs}ms)\n${texts}`);

      for (const blk of r.result.content) {
        if (blk.type === "image") {
          outContent.push(blk);
        }
      }
    }

    outContent.unshift({ type: "text", text: textSections.join("\n\n---\n\n") });
    return {
      isError: anyError,
      content: outContent,
    };
  }
}
