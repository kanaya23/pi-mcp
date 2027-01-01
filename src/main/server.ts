import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { ActivityEntry, ActivityOutcome, AgentSessionSummary } from "../shared/types";
import { decodePairingPayload } from "../shared/pairing";
import { Config } from "./config";
import { DeviceRegistry, getPackageVersion, probeDeviceHealth, proxyMcpRpc, renderPairPageHtml } from "./devices";
import { FlightRecorder } from "./flight_recorder";
import { OAuthStore } from "./oauth";
import { ApprovalManager, evaluateToolCall } from "./security";
import { SkillRegistry } from "./skills";
import { TailscaleManager, type TailscaleWhoisInfo } from "./tailscale";
import {
  formatTmpfilesNote,
  TMPFILES_DEFAULT_EXPIRE_SEC,
  uploadBufferToTmpfiles,
  uploadFileToTmpfiles,
} from "./tmpfiles";
import { PiToolset, type MediaFileRef, type ToolResult } from "./tools";

interface AgentSession {
  id: string;
  name: string;
  sessionId?: string;
  cwd: string;
  established: boolean;
  allowedDirs: Set<string>;
  createdFiles: Set<string>;
  createdAt: number;
  lastSeenAt: number;
}

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_VERSION = getPackageVersion();
const EPHEMERAL_SHOT_TTL_MS = 5 * 60 * 1000;
const EPHEMERAL_VIDEO_TTL_MS = 10 * 60 * 1000;
const MAX_EPHEMERAL_SHOTS = 16;
const MAX_EPHEMERAL_SHOT_BYTES = 32 * 1024 * 1024;
const MAX_EPHEMERAL_FILE_ITEMS = 8;
const MAX_EPHEMERAL_FILE_BYTES = 500 * 1024 * 1024;
const SHOT_STREAM_HIGH_WATER_MARK = 1024 * 1024; // 1 MB chunks for fast video streaming
const DEFAULT_MAX_MCP_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_FORM_BODY_BYTES = 128 * 1024;
const MAX_ACTIVITY_ARGS_JSON_CHARS = 12_000;
const ARGS_TRUNCATION_SUFFIX = "... [truncated]";
const PAIR_COOKIE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_PAIR_COOKIES = 200;
const DISALLOWED_REDIRECT_SCHEMES = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "file:",
  "blob:",
  "about:",
]);
const SHOT_ROUTE_RE =
  /^\/shot\/([A-Za-z0-9_-]{20,64})\.(png|jpg|jpeg|webp|gif|bmp|mp4|webm|mov|mkv|avi|m4v)$/i;

interface EphemeralShot {
  data?: Buffer;
  filePath?: string;
  size: number;
  deleteFileOnRemove?: boolean;
  mimeType: string;
  ext: string;
  filename: string;
  createdAt: number;
  expiresAt: number;
  coveredRanges?: Array<[number, number]>;
  inFlight?: boolean;
}

export class PayloadTooLargeError extends Error {
  public readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`Request body exceeds maximum allowed size (${maxBytes} bytes).`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export function capArgsJson(args: unknown, maxChars = MAX_ACTIVITY_ARGS_JSON_CHARS): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(args, null, 2) ?? "";
  } catch {
    serialized = String(args ?? "");
  }
  if (serialized.length <= maxChars) return serialized;
  const sliceLen = Math.max(0, maxChars - ARGS_TRUNCATION_SUFFIX.length);
  return serialized.slice(0, sliceLen) + ARGS_TRUNCATION_SUFFIX;
}

export function parseByteRange(
  rangeHeader: string | undefined,
  totalSize: number,
): { start: number; end: number } | "invalid" | null {
  if (!rangeHeader || !rangeHeader.trim()) return null;
  const m = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return "invalid";
  if (totalSize <= 0) return "invalid";
  if (!rawStart && rawEnd) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd ? Math.min(totalSize - 1, Number(rawEnd)) : totalSize - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return "invalid";
  }
  return { start, end };
}

export function mergeByteRanges(
  existing: Array<[number, number]>,
  next: [number, number],
): Array<[number, number]> {
  const all = [...existing, next].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of all) {
    if (merged.length === 0 || s > merged[merged.length - 1][1] + 1) {
      merged.push([s, e]);
    } else if (e > merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = e;
    }
  }
  return merged;
}

export function isFullRangeCovered(ranges: Array<[number, number]>, totalSize: number): boolean {
  if (totalSize <= 0) return true;
  return ranges.length === 1 && ranges[0][0] === 0 && ranges[0][1] >= totalSize - 1;
}

interface NodeMediaRef {
  path: string;
  mimeType: string;
  size: number;
}

function mimeToExt(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  if (m.includes("webp")) return "webp";
  if (m.includes("gif")) return "gif";
  if (m.includes("bmp")) return "bmp";
  if (m.includes("mp4")) return "mp4";
  if (m.includes("webm")) return "webm";
  if (m.includes("quicktime")) return "mov";
  if (m.includes("matroska")) return "mkv";
  if (m.includes("msvideo")) return "avi";
  if (m.includes("m4v")) return "m4v";
  return "png";
}

function downloadRemoteToTempFile(urlStr: string, ext: string, maxBytes: number): Promise<{ filePath: string; size: number }> {
  return new Promise((resolve, reject) => {
    let urlObj: URL;
    try {
      urlObj = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    const dir = path.join(os.tmpdir(), "pi-mcp-media");
    fs.mkdirSync(dir, { recursive: true });
    const tmpFile = path.join(dir, `${crypto.randomBytes(12).toString("hex")}.${ext}`);
    const out = fs.createWriteStream(tmpFile);
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      out.destroy();
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore cleanup error
      }
      reject(err);
    };
    const client = urlObj.protocol === "https:" ? https : http;
    const req = client.get(urlObj, { timeout: 120_000 }, (res) => {
      if ((res.statusCode ?? 0) !== 200) {
        res.resume();
        fail(new Error(`Node returned HTTP ${res.statusCode} for media stream.`));
        return;
      }
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          fail(new Error("Remote video exceeded max allowed size."));
          return;
        }
        out.write(chunk);
      });
      res.on("end", () => {
        out.end(() => {
          if (settled) return;
          settled = true;
          resolve({ filePath: tmpFile, size: total });
        });
      });
      res.on("error", (err) => fail(err));
    });
    req.on("timeout", () => {
      req.destroy();
      fail(new Error("Timed out streaming remote video from Node."));
    });
    req.on("error", (err) => fail(err));
    out.on("error", (err) => fail(err));
  });
}

function tsNow(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

export function formatTranscriptMarkdown(
  activities: ActivityEntry[],
  meta: { hostname?: string; version?: string; workspace?: string; exportedAt?: string } = {},
): string {
  const ordered = [...activities].reverse();
  const lines: string[] = [
    "# Pi-MCP Session Transcript",
    "",
    `- **Exported:** ${meta.exportedAt || new Date().toISOString()}`,
    ...(meta.hostname ? [`- **Host:** ${meta.hostname}`] : []),
    ...(meta.version ? [`- **Version:** v${meta.version.replace(/^v/i, "")}`] : []),
    ...(meta.workspace ? [`- **Workspace:** \`${meta.workspace}\``] : []),
    `- **Tool calls:** ${ordered.length}`,
    "",
    "---",
    "",
  ];

  if (ordered.length === 0) {
    lines.push("_No tool calls recorded in this session._", "");
    return lines.join("\n");
  }

  for (let i = 0; i < ordered.length; i += 1) {
    const a = ordered[i];
    const devTag = a.deviceName ? ` · ${a.deviceName}` : "";
    const durTag = typeof a.durationMs === "number" ? ` · ${a.durationMs}ms` : "";
    lines.push(`## ${i + 1}. \`${a.toolName}\` — ${a.outcome.toUpperCase()} (\`${a.timestamp}\`${devTag}${durTag})`);
    lines.push("");
    if (a.summary) {
      lines.push(`> ${a.summary.replace(/\r?\n/g, " ")}`);
      lines.push("");
    }
    lines.push("**Arguments**");
    lines.push("```json");
    lines.push(a.argsJson || "{}");
    lines.push("```");
    lines.push("");
    if (a.detail) {
      lines.push("**Result**");
      lines.push("```text");
      lines.push(a.detail);
      lines.push("```");
      lines.push("");
    }
    lines.push("---", "");
  }
  return lines.join("\n");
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

function readRequestBody(
  req: http.IncomingMessage,
  maxBytes = DEFAULT_MAX_MCP_BODY_BYTES,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declaredLen = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      req.resume();
      reject(new PayloadTooLargeError(maxBytes));
      return;
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const finish = (buf: Buffer) => {
      if (settled) return;
      settled = true;
      resolve(buf);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.resume();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(Buffer.concat(chunks)));
    req.on("error", () => finish(Buffer.concat(chunks)));
    req.on("aborted", () => finish(Buffer.concat(chunks)));
  });
}

export class PiMCPServer {
  public readonly config: Config;
  public readonly oauth: OAuthStore;
  public readonly skills: SkillRegistry;
  public readonly toolset: PiToolset;
  public readonly approvals: ApprovalManager;
  public readonly deviceRegistry = new DeviceRegistry();

  public workspaceEpoch = 1;
  public sessionEstablished = false;
  public readonly recorder?: FlightRecorder;
  private readonly sessions = new Set<string>();
  private readonly agents = new Map<string, AgentSession>();
  private readonly sessionDefaultAgent = new Map<string, string>();
  private readonly sseStreams = new Set<http.ServerResponse>();
  private readonly sseStreamsBySession = new Map<string, Set<http.ServerResponse>>();
  private readonly sessionAllowedDirs = new Set<string>();
  private readonly sessionCreatedFiles = new Set<string>();
  private readonly activities: ActivityEntry[] = [];
  private readonly pairCookies = new Map<string, number>();
  private readonly ephemeralShots = new Map<string, EphemeralShot>();
  private readonly httpServer: http.Server;
  private readonly remoteListeners = new Map<
    "tailscale" | "lan",
    { server: http.Server; ip: string; port: number }
  >();
  private ephemeralShareToken = "";
  private ephemeralShareExpiresAt = 0;
  private readonly whoisFn: (ip: string) => Promise<TailscaleWhoisInfo | null>;
  private readonly selfLoginFn: () => Promise<string>;
  private readonly onActivityChange?: () => void;
  private readonly onDevicesChange?: () => void;

  constructor(opts: {
    config: Config;
    skills: SkillRegistry;
    approvals: ApprovalManager;
    recorder?: FlightRecorder;
    whoisFn?: (ip: string) => Promise<TailscaleWhoisInfo | null>;
    selfLoginFn?: () => Promise<string>;
    onActivityChange?: () => void;
    onDevicesChange?: () => void;
  }) {
    this.config = opts.config;
    this.skills = opts.skills;
    this.approvals = opts.approvals;
    this.recorder = opts.recorder;
    this.oauth = new OAuthStore(this.config);
    this.toolset = new PiToolset(this.config, this.skills, this.recorder, opts.onActivityChange);
    const tsFallback = new TailscaleManager();
    this.whoisFn = opts.whoisFn ?? ((ip) => tsFallback.whoisIp(ip));
    this.selfLoginFn = opts.selfLoginFn ?? (() => tsFallback.getSelfLoginName());
    this.onActivityChange = opts.onActivityChange;
    this.onDevicesChange = opts.onDevicesChange;

    this.httpServer = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        this._handleRequestError(req, res, err);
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
    this.sseStreamsBySession.clear();
    this.pairCookies.clear();
    for (const tok of Array.from(this.ephemeralShots.keys())) {
      this._deleteEphemeralShot(tok);
    }
    this.revokeEphemeralShareToken();
    const stopRemote = this.stopRemoteListener();
    const stopMain = new Promise<void>((resolve) => {
      this.httpServer.close(() => resolve());
      this.httpServer.closeAllConnections?.();
    });
    return Promise.all([stopRemote, stopMain]).then(() => undefined);
  }

  public getRemoteBindInfo(mode?: "tailscale" | "lan"): { ip: string; mode: "tailscale" | "lan" | "" } {
    if (mode) {
      const rec = this.remoteListeners.get(mode);
      return rec ? { ip: rec.ip, mode } : { ip: "", mode: "" };
    }
    const ts = this.remoteListeners.get("tailscale");
    if (ts) return { ip: ts.ip, mode: "tailscale" };
    const lan = this.remoteListeners.get("lan");
    if (lan) return { ip: lan.ip, mode: "lan" };
    return { ip: "", mode: "" };
  }

  public issueEphemeralShareToken(ttlMs = 4 * 60 * 60 * 1000): { token: string; expiresAt: number } {
    this.ephemeralShareToken = crypto.randomBytes(24).toString("base64url");
    this.ephemeralShareExpiresAt = Date.now() + ttlMs;
    return { token: this.ephemeralShareToken, expiresAt: this.ephemeralShareExpiresAt };
  }

  public revokeEphemeralShareToken(): void {
    this.ephemeralShareToken = "";
    this.ephemeralShareExpiresAt = 0;
  }

  public hasValidEphemeralToken(authHeader: string): boolean {
    if (!authHeader.startsWith("Bearer ")) return false;
    const provided = Buffer.from(authHeader.slice(7).trim(), "utf-8");
    if (this.config.persistLanShare && this.config.persistentLanToken) {
      const persistent = Buffer.from(this.config.persistentLanToken, "utf-8");
      if (provided.length === persistent.length && crypto.timingSafeEqual(provided, persistent)) {
        return true;
      }
    }
    if (!this.ephemeralShareToken || Date.now() > this.ephemeralShareExpiresAt) return false;
    const expected = Buffer.from(this.ephemeralShareToken, "utf-8");
    if (provided.length !== expected.length) return false;
    return crypto.timingSafeEqual(provided, expected);
  }

  public async startRemoteListener(
    bindIp: string,
    mode: "tailscale" | "lan",
    port = this.config.port,
  ): Promise<number> {
    if (this.config.role !== "node") {
      throw new Error("Controller role cannot open an inbound remote listener. Switch role to Node first.");
    }
    await this.stopRemoteListener(mode);
    const srv = http.createServer((req, res) => {
      this._handleRequest(req, res, mode).catch((err) => {
        this._handleRequestError(req, res, err);
      });
    });
    srv.on("connection", (socket) => socket.on("error", () => undefined));
    srv.on("clientError", (_err, socket) => {
      if (!socket.destroyed) socket.destroy();
    });

    const boundPort = await new Promise<number>((resolve, reject) => {
      const onErr = (err: Error) => reject(err);
      srv.once("error", onErr);
      srv.listen(port, bindIp, () => {
        srv.off("error", onErr);
        const addr = srv.address();
        resolve(typeof addr === "object" && addr ? addr.port : port);
      });
    });
    this.remoteListeners.set(mode, { server: srv, ip: bindIp, port: boundPort });
    return boundPort;
  }

  public stopRemoteListener(mode?: "tailscale" | "lan"): Promise<void> {
    const targets: Array<"tailscale" | "lan"> = mode ? [mode] : ["tailscale", "lan"];
    const closers: Array<Promise<void>> = [];
    for (const m of targets) {
      const rec = this.remoteListeners.get(m);
      if (!rec) continue;
      this.remoteListeners.delete(m);
      closers.push(
        new Promise((resolve) => {
          rec.server.close(() => resolve());
          rec.server.closeAllConnections?.();
        }),
      );
    }
    return Promise.all(closers).then(() => undefined);
  }

  public async claimPairingCode(code: string): Promise<{
    device: ReturnType<DeviceRegistry["upsertClaimedDevice"]>;
    reachable: boolean;
  }> {
    if (this.config.role !== "controller") {
      throw new Error("Switch this Pi-MCP instance to Controller role first.");
    }
    const payload = decodePairingPayload(code);
    const health = await probeDeviceHealth(payload.url, 3_500);
    const device = this.deviceRegistry.upsertClaimedDevice(payload, health);
    if (payload.transport === "lan" && (!payload.expiresAt || payload.expiresAt <= 0)) {
      this.config.upsertSavedDevice({
        id: device.id,
        name: device.name,
        url: device.url,
        os: device.os,
        transport: device.transport,
        bearerToken: payload.token,
      });
    }
    this.onDevicesChange?.();
    this.onActivityChange?.();
    return { device, reachable: health.ok };
  }

  public bumpWorkspaceEpoch(): number {
    this.workspaceEpoch += 1;
    this.approvals.cancelAll("Workspace changed; pending approval canceled.");
    this.sessionEstablished = false;
    this.sessionAllowedDirs.clear();
    this.sessionCreatedFiles.clear();
    for (const agent of this.agents.values()) {
      agent.established = false;
      agent.allowedDirs.clear();
      agent.createdFiles.clear();
      agent.cwd = this.config.rootDir;
    }
    return this.workspaceEpoch;
  }

  public resetSession(agentId?: string): number {
    if (agentId && this.agents.has(agentId)) {
      const agent = this.agents.get(agentId)!;
      agent.established = false;
      agent.allowedDirs.clear();
      agent.createdFiles.clear();
      agent.lastSeenAt = Date.now();
      this.toolset.killTasksByOwner(agentId);
      for (let i = this.activities.length - 1; i >= 0; i -= 1) {
        if (this.activities[i].agentId === agentId) {
          this.activities.splice(i, 1);
        }
      }
      this.sessionEstablished = Array.from(this.agents.values()).some((a) => a.established);
      this.onActivityChange?.();
      return this.workspaceEpoch;
    }
    this.workspaceEpoch += 1;
    this.approvals.cancelAll("Session reset; pending approval canceled.");
    this.sessionEstablished = false;
    this.deviceRegistry.clearAllEstablished();
    this.sessionAllowedDirs.clear();
    this.sessionCreatedFiles.clear();
    this.agents.clear();
    this.sessionDefaultAgent.clear();
    this.toolset.killAllTasks();
    this.activities.length = 0;
    this.onActivityChange?.();
    return this.workspaceEpoch;
  }

  public closeAgent(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent) return false;
    this.toolset.killTasksByOwner(agentId);
    this.agents.delete(agentId);
    for (const [sid, aid] of this.sessionDefaultAgent.entries()) {
      if (aid === agentId) this.sessionDefaultAgent.delete(sid);
    }
    this.sessionEstablished = Array.from(this.agents.values()).some((a) => a.established);
    this.onActivityChange?.();
    return true;
  }

  public listAgents(): AgentSessionSummary[] {
    const pending = this.approvals.listPending();
    const running = this.toolset.listRunningTasks();
    return Array.from(this.agents.values())
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((a) => ({
        id: a.id,
        name: a.name,
        cwd: a.cwd,
        established: a.established,
        createdAt: a.createdAt,
        lastSeenAt: a.lastSeenAt,
        allowedDirCount: a.allowedDirs.size,
        pendingApprovalCount: pending.filter((p) => p.agentId === a.id).length,
        runningTaskCount: running.filter((t) => t.agentId === a.id).length,
        activityCount: this.activities.filter((act) => act.agentId === a.id).length,
      }));
  }

  private _mintAgentId(): string {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const num = crypto.randomInt(1000, 10000);
      const id = `id-${num}`;
      if (!this.agents.has(id)) return id;
    }
    return `id-${crypto.randomInt(10000, 100000)}`;
  }

  private _sanitizeAgentName(raw: unknown, fallbackId: string): string {
    const clean = String(raw ?? "")
      .replace(/[\r\n\t]+/g, " ")
      .trim()
      .slice(0, 40);
    return clean || fallbackId;
  }

  private _getOrCreateAgentForEstablish(
    args: Record<string, unknown>,
    transportSid: string,
  ): AgentSession {
    const now = Date.now();
    const reqId = typeof args.agent_id === "string" ? args.agent_id.trim() : "";
    const existing = reqId ? this.agents.get(reqId) : undefined;
    const rawCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
    let resolvedCwd = existing?.cwd || this.config.rootDir;
    if (rawCwd) {
      try {
        resolvedCwd = this.toolset.resolvePath(rawCwd, existing?.cwd || this.config.rootDir);
      } catch {
        resolvedCwd = this.config.rootDir;
      }
    }

    if (existing) {
      if (args.name || args.label) {
        existing.name = this._sanitizeAgentName(args.name ?? args.label, existing.id);
      }
      existing.cwd = resolvedCwd;
      existing.established = true;
      existing.lastSeenAt = now;
      if (transportSid) {
        existing.sessionId = transportSid;
        this.sessionDefaultAgent.set(transportSid, existing.id);
      }
      this.onActivityChange?.();
      return existing;
    }

    const id = this._mintAgentId();
    const name = this._sanitizeAgentName(args.name ?? args.label, id);
    const agent: AgentSession = {
      id,
      name,
      sessionId: transportSid || undefined,
      cwd: resolvedCwd,
      established: true,
      allowedDirs: new Set<string>(),
      createdFiles: new Set<string>(),
      createdAt: now,
      lastSeenAt: now,
    };
    this.agents.set(id, agent);
    if (transportSid) {
      this.sessionDefaultAgent.set(transportSid, id);
    }
    this.onActivityChange?.();
    return agent;
  }

  public listActivities(): ActivityEntry[] {
    return [...this.activities];
  }

  public listAllowedDirs(agentId?: string): string[] {
    if (agentId) {
      const agent = this.agents.get(agentId);
      return agent ? Array.from(agent.allowedDirs).sort() : [];
    }
    const combined = new Set<string>(this.sessionAllowedDirs);
    for (const agent of this.agents.values()) {
      for (const d of agent.allowedDirs) combined.add(d);
    }
    return Array.from(combined).sort();
  }

  public revokeAllowedDir(dir: string, agentId?: string): void {
    const resolved = path.resolve(dir);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    const revokeFrom = (set: Set<string>) => {
      for (const existing of Array.from(set)) {
        const ek = process.platform === "win32" ? existing.toLowerCase() : existing;
        if (ek === key) {
          set.delete(existing);
        }
      }
    };
    if (agentId) {
      const agent = this.agents.get(agentId);
      if (agent) revokeFrom(agent.allowedDirs);
    } else {
      revokeFrom(this.sessionAllowedDirs);
      for (const agent of this.agents.values()) {
        revokeFrom(agent.allowedDirs);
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

  private _deleteEphemeralShot(token: string): void {
    const shot = this.ephemeralShots.get(token);
    if (!shot) return;
    this.ephemeralShots.delete(token);
    if (shot.deleteFileOnRemove && shot.filePath) {
      try {
        if (fs.existsSync(shot.filePath)) fs.unlinkSync(shot.filePath);
      } catch {
        // ignore temp cleanup failure
      }
    }
  }

  private _mediaBaseUrl(): string {
    return (this.config.mediaPublicUrl || this.config.publicUrl || "").replace(/\/+$/, "");
  }

  private _pruneExpiredShots(): void {
    const now = Date.now();
    for (const [tok, shot] of Array.from(this.ephemeralShots.entries())) {
      if (now > shot.expiresAt) {
        this._deleteEphemeralShot(tok);
      }
    }
  }

  public registerEphemeralShot(
    data: Buffer,
    mimeType: string,
    ttlMs = EPHEMERAL_SHOT_TTL_MS,
  ): { token: string; filename: string; path: string; url: string; expiresAt: number } {
    this._pruneExpiredShots();
    let memCount = 0;
    let totalBytes = 0;
    const memOldestFirst: Array<[string, EphemeralShot]> = [];
    for (const [tok, s] of this.ephemeralShots.entries()) {
      if (s.data) {
        memCount += 1;
        totalBytes += s.size;
        memOldestFirst.push([tok, s]);
      }
    }
    memOldestFirst.sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [tok, shot] of memOldestFirst) {
      if (memCount < MAX_EPHEMERAL_SHOTS && totalBytes + data.length <= MAX_EPHEMERAL_SHOT_BYTES) {
        break;
      }
      this._deleteEphemeralShot(tok);
      memCount -= 1;
      totalBytes -= shot.size;
    }

    const token = crypto.randomBytes(24).toString("base64url");
    const ext = mimeToExt(mimeType);
    const filename = `pi-shot-${token.slice(0, 8)}.${ext}`;
    const now = Date.now();
    const expiresAt = now + ttlMs;
    this.ephemeralShots.set(token, {
      data,
      size: data.length,
      mimeType,
      ext,
      filename,
      createdAt: now,
      expiresAt,
    });
    const relPath = `/shot/${token}.${ext}`;
    const base = this._mediaBaseUrl();
    const url = base ? `${base}${relPath}` : "";
    return { token, filename, path: relPath, url, expiresAt };
  }

  public registerEphemeralFile(
    filePath: string,
    mimeType: string,
    size: number,
    opts: { ttlMs?: number; deleteFileOnRemove?: boolean } = {},
  ): { token: string; filename: string; path: string; url: string; expiresAt: number } {
    this._pruneExpiredShots();
    const fileOldestFirst = Array.from(this.ephemeralShots.entries())
      .filter(([, s]) => Boolean(s.filePath))
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    let fileCount = fileOldestFirst.length;
    for (const [tok] of fileOldestFirst) {
      if (fileCount < MAX_EPHEMERAL_FILE_ITEMS) break;
      this._deleteEphemeralShot(tok);
      fileCount -= 1;
    }

    const token = crypto.randomBytes(24).toString("base64url");
    const ext = mimeToExt(mimeType);
    const filename = `pi-media-${token.slice(0, 8)}.${ext}`;
    const now = Date.now();
    const ttlMs = opts.ttlMs ?? EPHEMERAL_VIDEO_TTL_MS;
    const expiresAt = now + ttlMs;
    this.ephemeralShots.set(token, {
      filePath,
      size,
      deleteFileOnRemove: Boolean(opts.deleteFileOnRemove),
      mimeType,
      ext,
      filename,
      createdAt: now,
      expiresAt,
    });
    const relPath = `/shot/${token}.${ext}`;
    const base = this._mediaBaseUrl();
    const url = base ? `${base}${relPath}` : "";
    return { token, filename, path: relPath, url, expiresAt };
  }

  private _appendShotLinksToContent(
    content: Array<Record<string, unknown>>,
    links: string[],
    ttlMinutes: number,
  ): void {
    if (links.length === 0) return;
    const note =
      links.length === 1
        ? `One-time download URL (auto-deleted on first download, expires in ${ttlMinutes}m): ${links[0]}`
        : `One-time download URLs (each auto-deleted on first download, expires in ${ttlMinutes}m):\n${links.join("\n")}`;
    const firstText = content.find((b) => b && b.type === "text" && typeof b.text === "string");
    if (firstText) {
      firstText.text = `${String(firstText.text)}\n${note}`;
    } else {
      content.unshift({ type: "text", text: note });
    }
  }

  private async _attachEphemeralShotUrls(result: Record<string, unknown>, isProxiedHop: boolean): Promise<void> {
    if (isProxiedHop || result.isError) return;
    if (!Array.isArray(result.content)) return;
    const content = result.content as Array<Record<string, unknown>>;
    const useTmpfiles = this.config.tmpfilesTransferEnabled;
    if (!useTmpfiles && !this._mediaBaseUrl()) return;

    const notes: string[] = [];
    const shotLinks: string[] = [];
    for (const blk of content) {
      if (blk && blk.type === "image" && typeof blk.data === "string" && blk.data.length > 0) {
        try {
          const buf = Buffer.from(blk.data, "base64");
          if (buf.length === 0) continue;
          const mime = typeof blk.mimeType === "string" && blk.mimeType ? blk.mimeType : "image/png";
          const ext = mimeToExt(mime);
          if (useTmpfiles) {
            try {
              const up = await uploadBufferToTmpfiles({
                data: buf,
                filename: `pi-shot-${crypto.randomBytes(4).toString("hex")}.${ext}`,
                mimeType: mime,
                expireSec: TMPFILES_DEFAULT_EXPIRE_SEC,
                encrypt: this.config.tmpfilesEncryptEnabled,
              });
              notes.push(formatTmpfilesNote(up, ext));
              continue;
            } catch (err) {
              const fallback = this._mediaBaseUrl() ? " (falling back to mediator tunnel)" : "";
              notes.push(`tmpfiles.org upload failed${fallback}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          if (this._mediaBaseUrl()) {
            const shot = this.registerEphemeralShot(buf, mime);
            if (shot.url) {
              shotLinks.push(shot.url);
            }
          }
        } catch {
          // ignore malformed image payloads
        }
      }
    }
    if (notes.length > 0) {
      const firstText = content.find((b) => b && b.type === "text" && typeof b.text === "string");
      const joined = notes.join("\n");
      if (firstText) {
        firstText.text = `${String(firstText.text)}\n${joined}`;
      } else {
        content.unshift({ type: "text", text: joined });
      }
    }
    this._appendShotLinksToContent(content, shotLinks, Math.max(1, Math.round(EPHEMERAL_SHOT_TTL_MS / 60_000)));
  }

  private async _attachLocalMediaFiles(result: ToolResult, isProxiedHop: boolean): Promise<void> {
    const files = result._mediaFiles;
    delete result._mediaFiles;
    if (!files || files.length === 0 || result.isError) return;

    const ttlMin = Math.max(1, Math.round(EPHEMERAL_VIDEO_TTL_MS / 60_000));
    if (isProxiedHop) {
      const nodeMedia: NodeMediaRef[] = [];
      for (const f of files) {
        if (!fs.existsSync(f.filePath)) continue;
        const reg = this.registerEphemeralFile(f.filePath, f.mimeType, f.size, {
          deleteFileOnRemove: false,
        });
        nodeMedia.push({ path: reg.path, mimeType: f.mimeType, size: f.size });
      }
      if (nodeMedia.length > 0) {
        (result as unknown as Record<string, unknown>)._piNodeMedia = nodeMedia;
      }
      return;
    }

    const useTmpfiles = this.config.tmpfilesTransferEnabled;
    if (!useTmpfiles && !this._mediaBaseUrl()) {
      const firstText = result.content.find((b) => b.type === "text");
      if (firstText && firstText.type === "text") {
        firstText.text += "\nStart a public tunnel (or enable tmpfiles.org Transfer in Settings) to generate a download URL for this video.";
      }
      return;
    }

    const notes: string[] = [];
    const links: string[] = [];
    for (const f of files) {
      if (!fs.existsSync(f.filePath)) continue;
      if (useTmpfiles) {
        try {
          const ext = mimeToExt(f.mimeType);
          const up = await uploadFileToTmpfiles({
            filePath: f.filePath,
            mimeType: f.mimeType,
            expireSec: TMPFILES_DEFAULT_EXPIRE_SEC,
            encrypt: this.config.tmpfilesEncryptEnabled,
          });
          notes.push(formatTmpfilesNote(up, ext));
          continue;
        } catch (err) {
          const fallback = this._mediaBaseUrl() ? " (falling back to mediator tunnel)" : "";
          notes.push(`tmpfiles.org upload failed${fallback}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (this._mediaBaseUrl()) {
        const reg = this.registerEphemeralFile(f.filePath, f.mimeType, f.size, {
          deleteFileOnRemove: false,
        });
        if (reg.url) links.push(reg.url);
      }
    }
    if (notes.length > 0) {
      const firstText = result.content.find((b) => b.type === "text");
      if (firstText && firstText.type === "text") {
        firstText.text += `\n${notes.join("\n")}`;
      }
    }
    this._appendShotLinksToContent(result.content as Array<Record<string, unknown>>, links, ttlMin);
  }

  private async _attachProxiedNodeMedia(
    resObj: Record<string, unknown>,
    nodeBaseUrl: string,
    isProxiedHop: boolean,
  ): Promise<void> {
    const nodeMedia = resObj._piNodeMedia as NodeMediaRef[] | undefined;
    delete resObj._piNodeMedia;
    if (isProxiedHop || !Array.isArray(nodeMedia) || nodeMedia.length === 0 || resObj.isError) return;
    if (!Array.isArray(resObj.content)) return;
    const content = resObj.content as Array<Record<string, unknown>>;

    const useTmpfiles = this.config.tmpfilesTransferEnabled;
    if (!useTmpfiles && !this._mediaBaseUrl()) {
      const firstText = content.find((b) => b && b.type === "text" && typeof b.text === "string");
      if (firstText) {
        firstText.text = `${String(firstText.text)}\nStart a public tunnel (or enable tmpfiles.org Transfer) on the Controller to generate a download URL for this remote video.`;
      }
      return;
    }

    const notes: string[] = [];
    const links: string[] = [];
    const base = nodeBaseUrl.replace(/\/+$/, "");
    for (const item of nodeMedia) {
      if (!item?.path || !SHOT_ROUTE_RE.test(item.path)) continue;
      try {
        const ext = mimeToExt(item.mimeType || "video/mp4");
        const fetched = await downloadRemoteToTempFile(`${base}${item.path}`, ext, MAX_EPHEMERAL_FILE_BYTES);
        if (useTmpfiles) {
          try {
            const up = await uploadFileToTmpfiles({
              filePath: fetched.filePath,
              mimeType: item.mimeType || "video/mp4",
              expireSec: TMPFILES_DEFAULT_EXPIRE_SEC,
              encrypt: this.config.tmpfilesEncryptEnabled,
            });
            try {
              if (fs.existsSync(fetched.filePath)) fs.unlinkSync(fetched.filePath);
            } catch {
              // ignore cleanup
            }
            notes.push(formatTmpfilesNote(up, ext));
            continue;
          } catch (err) {
            const fallback = this._mediaBaseUrl() ? " (falling back to mediator tunnel)" : "";
            notes.push(`tmpfiles.org upload failed${fallback}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (this._mediaBaseUrl()) {
          const reg = this.registerEphemeralFile(fetched.filePath, item.mimeType || "video/mp4", fetched.size, {
            deleteFileOnRemove: true,
          });
          if (reg.url) links.push(reg.url);
        } else {
          try {
            if (fs.existsSync(fetched.filePath)) fs.unlinkSync(fetched.filePath);
          } catch {
            // ignore cleanup
          }
        }
      } catch (err) {
        const msg = `Could not stage remote video: ${err instanceof Error ? err.message : String(err)}`;
        notes.push(msg);
      }
    }
    if (notes.length > 0) {
      const firstText = content.find((b) => b && b.type === "text" && typeof b.text === "string");
      if (firstText) {
        firstText.text = `${String(firstText.text)}\n${notes.join("\n")}`;
      }
    }
    this._appendShotLinksToContent(content, links, Math.max(1, Math.round(EPHEMERAL_VIDEO_TTL_MS / 60_000)));
  }

  private _serveEphemeralShot(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    token: string,
    inline: boolean,
    consumeOnFinish: boolean,
  ): void {
    this._pruneExpiredShots();
    const shot = this.ephemeralShots.get(token);
    if (!shot) {
      this._sendJson(req, res, 404, {
        error: "not_found",
        message: "Media expired or already downloaded.",
      });
      return;
    }
    if (shot.filePath && !fs.existsSync(shot.filePath)) {
      this._deleteEphemeralShot(token);
      this._sendJson(req, res, 404, {
        error: "not_found",
        message: "Media file no longer exists on disk.",
      });
      return;
    }
    const totalSize = shot.data ? shot.data.length : shot.size;
    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const parsedRange = req.method === "HEAD" ? null : parseByteRange(rangeHeader, totalSize);
    if (parsedRange === "invalid") {
      res.writeHead(416, {
        ...this._corsHeaders(req),
        "Content-Range": `bytes */${totalSize}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store, private",
      });
      res.end();
      return;
    }

    const isPartial = parsedRange !== null;
    if (consumeOnFinish && !isPartial) {
      if (shot.inFlight) {
        this._sendJson(req, res, 410, {
          error: "gone",
          message: "Media download is already in progress.",
        });
        return;
      }
      shot.inFlight = true;
    }
    const start = isPartial ? parsedRange.start : 0;
    const end = isPartial ? parsedRange.end : Math.max(0, totalSize - 1);
    const sendLength = totalSize === 0 ? 0 : end - start + 1;
    const status = isPartial ? 206 : 200;
    const via = this.config.mediaPublicUrl ? "cloudflare-transfer" : "primary-tunnel";
    const startedAt = Date.now();

    const headers: Record<string, string> = {
      ...this._corsHeaders(req),
      "Content-Type": shot.mimeType,
      "Content-Length": String(sendLength),
      "Accept-Ranges": "bytes",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${shot.filename}"`,
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...(isPartial ? { "Content-Range": `bytes ${start}-${end}/${totalSize}` } : {}),
    };

    const recordTransfer = (burned: boolean, aborted: boolean) => {
      const elapsedMs = Math.max(1, Date.now() - startedAt);
      const mbps = Number((((sendLength * 8) / 1_000_000) / (elapsedMs / 1000)).toFixed(2));
      this.recorder?.boundary("shot_transfer", {
        method: req.method,
        path: `/shot/${token}.${shot.ext}`,
        status,
        bytes: sendLength,
        totalSize,
        range: isPartial ? `${start}-${end}` : null,
        elapsedMs,
        mbps,
        burned,
        aborted,
        via,
      });
    };

    if (consumeOnFinish) {
      res.once("close", () => {
        if (!isPartial && !res.writableFinished && this.ephemeralShots.get(token) === shot) {
          shot.inFlight = false;
        }
      });
      res.once("finish", () => {
        if (!res.writableFinished || (res.statusCode !== 200 && res.statusCode !== 206)) {
          if (!isPartial && this.ephemeralShots.get(token) === shot) {
            shot.inFlight = false;
          }
          recordTransfer(false, true);
          return;
        }
        let burned = false;
        if (!isPartial) {
          this._deleteEphemeralShot(token);
          burned = true;
        } else {
          shot.coveredRanges = mergeByteRanges(shot.coveredRanges ?? [], [start, end]);
          if (isFullRangeCovered(shot.coveredRanges, totalSize)) {
            this._deleteEphemeralShot(token);
            burned = true;
          }
        }
        recordTransfer(burned, false);
      });
    }
    if (req.method === "HEAD") {
      try {
        res.writeHead(200, headers);
        res.end();
      } catch {
        // ignore socket close
      }
      return;
    }
    if (shot.data) {
      try {
        res.writeHead(status, headers);
        res.end(isPartial ? shot.data.subarray(start, end + 1) : shot.data);
      } catch {
        // ignore socket close; leave shot intact if aborted before completion
      }
      return;
    }
    if (shot.filePath) {
      const streamOpts = isPartial
        ? { start, end, highWaterMark: SHOT_STREAM_HIGH_WATER_MARK }
        : { highWaterMark: SHOT_STREAM_HIGH_WATER_MARK };
      const stream = fs.createReadStream(shot.filePath, streamOpts);
      stream.on("error", () => {
        if (!res.headersSent) {
          this._sendJson(req, res, 404, {
            error: "not_found",
            message: "Could not read media file.",
          });
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
      req.on("close", () => {
        if (!res.writableFinished) {
          stream.destroy();
        }
      });
      try {
        res.writeHead(status, headers);
        stream.pipe(res);
      } catch {
        stream.destroy();
      }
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

  private _handleRequestError(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    err: unknown,
  ): void {
    if (err instanceof PayloadTooLargeError) {
      if (!res.headersSent) {
        this._sendJson(
          req,
          res,
          413,
          {
            error: "payload_too_large",
            message: err.message,
          },
          { Connection: "close" },
        );
      }
      return;
    }
    if (!res.headersSent) {
      this._sendJson(req, res, 500, {
        error: "internal_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private _prunePairCookies(now = Date.now()): void {
    for (const [token, expiresAt] of this.pairCookies.entries()) {
      if (expiresAt <= now) {
        this.pairCookies.delete(token);
      }
    }
    while (this.pairCookies.size > MAX_PAIR_COOKIES) {
      const oldest = this.pairCookies.keys().next().value;
      if (oldest === undefined) break;
      this.pairCookies.delete(oldest);
    }
  }

  private _validateAuthorizeRequest(
    clientId: string,
    redirectUri: string,
    requireRedirectUri: boolean,
  ): { ok: true } | { ok: false; error: string; message: string } {
    if (!clientId || !Object.prototype.hasOwnProperty.call(this.oauth.clients, clientId)) {
      return {
        ok: false,
        error: "invalid_client",
        message: "Unknown or unregistered client_id.",
      };
    }
    const client = this.oauth.clients[clientId];
    if (!redirectUri) {
      if (requireRedirectUri) {
        return {
          ok: false,
          error: "invalid_request",
          message: "Missing redirect_uri.",
        };
      }
      return { ok: true };
    }
    let parsedUri: URL;
    try {
      parsedUri = new URL(redirectUri);
    } catch {
      return {
        ok: false,
        error: "invalid_request",
        message: "Invalid redirect_uri URL.",
      };
    }
    if (DISALLOWED_REDIRECT_SCHEMES.has(parsedUri.protocol)) {
      return {
        ok: false,
        error: "invalid_request",
        message: "Disallowed redirect_uri scheme.",
      };
    }
    const registered = Array.isArray(client.redirect_uris) ? client.redirect_uris : [];
    if (registered.length > 0) {
      if (!registered.includes(redirectUri)) {
        return {
          ok: false,
          error: "invalid_request",
          message: "redirect_uri is not registered for this client.",
        };
      }
      return { ok: true };
    }
    if (parsedUri.protocol !== "http:" && parsedUri.protocol !== "https:") {
      return {
        ok: false,
        error: "invalid_request",
        message: "Only http: and https: redirect_uri schemes are allowed for clients without registered redirect_uris.",
      };
    }
    return { ok: true };
  }

  private _hasValidPairCookie(req: http.IncomingMessage): boolean {
    const now = Date.now();
    this._prunePairCookies(now);
    const cookieHeader = String(req.headers.cookie || "");
    for (const part of cookieHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx < 0) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k === "pi_pair_session") {
        const exp = this.pairCookies.get(v);
        if (exp !== undefined && exp > now) {
          return true;
        }
      }
    }
    return false;
  }

  private async _requireAuth(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    listenerMode?: "tailscale" | "lan",
  ): Promise<boolean> {
    const authHeader = String(req.headers.authorization || "");
    if (this.oauth.validateBearer(authHeader) || this.hasValidEphemeralToken(authHeader)) {
      return true;
    }
    if (listenerMode === "tailscale" && this.config.role === "node") {
      const remoteIp = String(req.socket.remoteAddress || "").replace(/^::ffff:/i, "");
      const caller = await this.whoisFn(remoteIp).catch(() => null);
      const selfLogin = (await this.selfLoginFn().catch(() => "")).toLowerCase();
      const callerLogin = (caller?.loginName || "").toLowerCase();
      const allowedBySelf = Boolean(selfLogin && callerLogin && callerLogin === selfLogin);
      const allowedByList = Boolean(
        callerLogin && this.config.trustedControllerLogins.includes(callerLogin),
      );
      if (allowedBySelf || allowedByList) {
        return true;
      }
      this._sendJson(req, res, 403, {
        error: "tailnet_forbidden",
        message: caller
          ? `Tailscale caller ${caller.loginName || caller.nodeName} is not authorized to control this Node.`
          : "Could not verify Tailscale caller identity via tailscale whois.",
      });
      return false;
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

  private async _handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    listenerMode?: "tailscale" | "lan",
  ): Promise<void> {
    res.on("error", () => undefined);

    const parsed = new URL(req.url || "/", "http://localhost");
    const pathname = parsed.pathname;
    const origin = this._publicOrigin(req);

    if (req.method === "OPTIONS") {
      this._sendBytes(req, res, 204, Buffer.alloc(0), "text/plain");
      return;
    }

    if (req.method === "HEAD") {
      const shotHead = pathname.match(SHOT_ROUTE_RE);
      if (shotHead) {
        const inline = parsed.searchParams.get("inline") === "1";
        this._serveEphemeralShot(req, res, shotHead[1], inline, false);
        return;
      }
      if (pathname === "/mcp") {
        if (!(await this._requireAuth(req, res, listenerMode))) return;
        this._sendBytes(req, res, 200, Buffer.alloc(0), "application/json");
        return;
      }
      this._sendBytes(req, res, 200, Buffer.alloc(0), "text/plain");
      return;
    }

    if (req.method === "GET") {
      const shotGet = pathname.match(SHOT_ROUTE_RE);
      if (shotGet) {
        const inline = parsed.searchParams.get("inline") === "1";
        this._serveEphemeralShot(req, res, shotGet[1], inline, true);
        return;
      }

      if (pathname === "/" || pathname === "/health") {
        this._sendJson(req, res, 200, {
          name: "pi-mcp",
          version: SERVER_VERSION,
          status: "ok",
          device_id: this.config.deviceId,
          hostname: os.hostname(),
          os: process.platform,
          role: this.config.role,
          mcp_url: `${origin}/mcp`,
          auth_mode: this.config.authMode,
          security_mode: this.config.securityMode,
          unrestricted: this.config.unrestricted,
          workspace_epoch: this.workspaceEpoch,
          active_agents: this.agents.size,
          tools: this.toolset.listTools().map((t) => t.name),
          skills: this.skills.listSkills().map((s) => s.name),
        });
        return;
      }

      if (pathname === "/pair") {
        const unlocked = this._hasValidPairCookie(req);
        this._sendBytes(req, res, 200, renderPairPageHtml(unlocked, os.hostname()), "text/html; charset=utf-8");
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
        const check = this._validateAuthorizeRequest(qs.client_id || "", qs.redirect_uri || "", false);
        if (!check.ok) {
          this._sendJson(req, res, 400, {
            error: check.error,
            message: check.message,
          });
          return;
        }
        const page = this.oauth.renderConsentPage(qs);
        this._sendBytes(req, res, 200, page, "text/html; charset=utf-8");
        return;
      }

      if (pathname === "/mcp") {
        if (!(await this._requireAuth(req, res, listenerMode))) return;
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
        const sseSid = String(req.headers["mcp-session-id"] || "").trim();
        this.sseStreams.add(res);
        if (sseSid) {
          let set = this.sseStreamsBySession.get(sseSid);
          if (!set) {
            set = new Set<http.ServerResponse>();
            this.sseStreamsBySession.set(sseSid, set);
          }
          set.add(res);
        }
        const ping = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(ping);
            this.sseStreams.delete(res);
            if (sseSid) this.sseStreamsBySession.get(sseSid)?.delete(res);
            return;
          }
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(ping);
            this.sseStreams.delete(res);
            if (sseSid) this.sseStreamsBySession.get(sseSid)?.delete(res);
          }
        }, 15_000);
        ping.unref();
        const cleanupSse = () => {
          clearInterval(ping);
          this.sseStreams.delete(res);
          if (sseSid) {
            const set = this.sseStreamsBySession.get(sseSid);
            if (set) {
              set.delete(res);
              if (set.size === 0) this.sseStreamsBySession.delete(sseSid);
            }
          }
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
        if (!(await this._requireAuth(req, res, listenerMode))) return;
        const sid = String(req.headers["mcp-session-id"] || "").trim();
        if (sid) {
          this.sessions.delete(sid);
          this.sessionDefaultAgent.delete(sid);
          const streams = this.sseStreamsBySession.get(sid);
          if (streams) {
            for (const s of Array.from(streams)) {
              this.sseStreams.delete(s);
              if (!s.destroyed && !s.writableEnded) {
                try {
                  s.end();
                } catch {
                  // ignore socket close
                }
              }
            }
            this.sseStreamsBySession.delete(sid);
          }
        }
        this._sendBytes(req, res, 204, Buffer.alloc(0), "text/plain");
        return;
      }
      this._sendJson(req, res, 404, { error: `Not found: ${pathname}` });
      return;
    }

    if (req.method === "POST") {
      if (pathname === "/oauth/register") {
        const raw = (await readRequestBody(req, DEFAULT_MAX_FORM_BODY_BYTES)).toString("utf-8") || "{}";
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
        const raw = (await readRequestBody(req, DEFAULT_MAX_FORM_BODY_BYTES)).toString("utf-8");
        const sp = new URLSearchParams(raw);
        const form: Record<string, string> = {};
        sp.forEach((v, k) => {
          form[k] = v;
        });
        const clientId = form.client_id || "";
        const redirectUri = form.redirect_uri || "";
        const state = form.state || "";
        const decision = form.decision || "deny";

        const check = this._validateAuthorizeRequest(clientId, redirectUri, decision === "approve");
        if (!check.ok) {
          this._sendJson(req, res, 400, {
            error: check.error,
            message: check.message,
          });
          return;
        }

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
        const raw = (await readRequestBody(req, DEFAULT_MAX_FORM_BODY_BYTES)).toString("utf-8");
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

      if (pathname === "/pair/unlock") {
        const raw = (await readRequestBody(req, DEFAULT_MAX_FORM_BODY_BYTES)).toString("utf-8");
        const sp = new URLSearchParams(raw);
        const password = sp.get("password") || "";
        if (!this.oauth.verifyAdminPassword(password)) {
          this._sendBytes(
            req,
            res,
            403,
            renderPairPageHtml(false, os.hostname(), "Incorrect passphrase. Check Pi-MCP Settings."),
            "text/html; charset=utf-8",
          );
          return;
        }
        const sid = crypto.randomBytes(24).toString("base64url");
        const now = Date.now();
        this.pairCookies.set(sid, now + PAIR_COOKIE_TTL_MS);
        this._prunePairCookies(now);
        const isHttps = String(req.headers["x-forwarded-proto"] || "").includes("https") || origin.startsWith("https://");
        const cookie = `pi_pair_session=${sid}; Path=/pair; HttpOnly; SameSite=Strict${isHttps ? "; Secure" : ""}`;
        this._sendBytes(req, res, 303, Buffer.alloc(0), "text/plain", {
          Location: "/pair",
          "Set-Cookie": cookie,
        });
        return;
      }

      if (pathname === "/pair/claim") {
        const authHeader = String(req.headers.authorization || "");
        if (!this._hasValidPairCookie(req) && !this.oauth.validateBearer(authHeader)) {
          this._sendJson(req, res, 401, { error: "unauthorized", message: "Unlock /pair or provide Bearer token." });
          return;
        }
        if (this.config.role !== "controller") {
          this._sendJson(req, res, 400, { error: "not_controller", message: "Switch this Pi-MCP instance to Controller role first." });
          return;
        }
        const raw = (await readRequestBody(req, DEFAULT_MAX_FORM_BODY_BYTES)).toString("utf-8");
        let code = "";
        try {
          const parsedBody = JSON.parse(raw || "{}") as { code?: string };
          code = String(parsedBody.code || "");
        } catch {
          this._sendJson(req, res, 400, { error: "invalid_json", message: "Expected JSON body with { code }." });
          return;
        }
        try {
          const { device, reachable } = await this.claimPairingCode(code);
          this._sendJson(req, res, 200, { ok: true, device, reachable });
        } catch (err) {
          this._sendJson(req, res, 400, {
            error: "invalid_pairing_code",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (pathname === "/mcp") {
        if (!(await this._requireAuth(req, res, listenerMode))) return;
        await this._handleMcpPost(req, res, listenerMode);
        return;
      }

      this._sendJson(req, res, 404, { error: `Not found: ${pathname}` });
      return;
    }

    this._sendJson(req, res, 405, { error: `Method not allowed: ${req.method}` });
  }

  private async _handleMcpPost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    _listenerMode?: "tailscale" | "lan",
  ): Promise<void> {
    const isProxiedHop = String(req.headers["x-pi-mcp-hop"] || "") === "1";
    const raw = (await readRequestBody(req, DEFAULT_MAX_MCP_BODY_BYTES)).toString("utf-8");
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

    const transportSid = String(req.headers["mcp-session-id"] || "").trim();

    if (Array.isArray(payload)) {
      const results = await Promise.all(
        payload.map((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            return Promise.resolve({
              response: {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Invalid Request" },
              },
              headers: {} as Record<string, string>,
            });
          }
          return this._dispatchRpc(item as Record<string, unknown>, isProxiedHop, transportSid);
        }),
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

    const { response, headers } = await this._dispatchRpc(
      payload as Record<string, unknown>,
      isProxiedHop,
      transportSid,
    );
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
    isProxiedHop = false,
    transportSid = "",
  ): Promise<{ response: Record<string, unknown> | null; headers: Record<string, string> }> {
    const method = String(rpc.method || "");
    const params = (rpc.params && typeof rpc.params === "object" ? rpc.params : {}) as Record<string, unknown>;
    const reqId = rpc.id;
    const isNotification = !("id" in rpc);
    const headers: Record<string, string> = {};

    const proxyable =
      method === "tools/list" ||
      method === "tools/call" ||
      method === "prompts/list" ||
      method === "prompts/get";
    if (
      proxyable &&
      this.config.role === "controller" &&
      this.config.activeDeviceId &&
      this.config.activeDeviceId !== "local"
    ) {
      if (isProxiedHop) {
        return {
          response: isNotification
            ? null
            : {
                jsonrpc: "2.0",
                id: reqId,
                error: { code: -32001, message: "Proxy hop loop detected (X-Pi-MCP-Hop)." },
              },
          headers,
        };
      }
      const targetRec = this.deviceRegistry.getRecord(this.config.activeDeviceId);
      if (!targetRec) {
        return {
          response: isNotification
            ? null
            : {
                jsonrpc: "2.0",
                id: reqId,
                error: { code: -32002, message: `Selected remote device is no longer available (${this.config.activeDeviceId}).` },
              },
          headers,
        };
      }
      const isToolCall = method === "tools/call";
      const toolName = isToolCall ? String(params.name || "unknown") : "";
      const toolArgs =
        isToolCall && params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      const actId = isToolCall ? crypto.randomBytes(6).toString("hex") : "";
      const started = Date.now();
      if (isToolCall) {
        this._recordActivity({
          id: actId,
          timestamp: tsNow(),
          toolName,
          summary: summarizeArgs(toolName, toolArgs),
          argsJson: capArgsJson(toolArgs),
          outcome: "pending",
          deviceId: targetRec.peer.id,
          deviceName: targetRec.peer.name,
        });
      }
      try {
        const forwarded = await proxyMcpRpc(targetRec.peer.url, rpc, {
          bearerToken: targetRec.bearerToken,
        });
        const durationMs = Date.now() - started;
        if (forwarded.status >= 400) {
          const errMsg = `Remote device ${targetRec.peer.name} returned HTTP ${forwarded.status}.`;
          if (isToolCall) {
            this._updateActivity(actId, { outcome: "error", durationMs, detail: errMsg });
          }
          return {
            response: isNotification
              ? null
              : {
                  jsonrpc: "2.0",
                  id: reqId,
                  error: {
                    code: -32003,
                    message: errMsg,
                  },
                },
            headers,
          };
        }
        const resObj = forwarded.body?.result as Record<string, unknown> | undefined;
        if (isToolCall && resObj) {
          await this._attachEphemeralShotUrls(resObj, isProxiedHop);
          await this._attachProxiedNodeMedia(resObj, targetRec.peer.url, isProxiedHop);
        }
        if (isToolCall) {
          const isErr = Boolean(resObj?.isError || forwarded.body?.error);
          let detail = "";
          if (forwarded.body?.error && typeof forwarded.body.error === "object") {
            detail = String((forwarded.body.error as Record<string, unknown>).message || JSON.stringify(forwarded.body.error));
          } else if (Array.isArray(resObj?.content)) {
            detail = (resObj.content as Array<Record<string, unknown>>)
              .map((c) => (typeof c.text === "string" ? c.text : c.type === "image" ? "[image]" : ""))
              .filter(Boolean)
              .join("\n")
              .slice(0, 32000);
          }
          this._updateActivity(actId, {
            outcome: isErr ? "error" : "ok",
            durationMs,
            detail,
          });
        }
        return { response: isNotification ? null : forwarded.body, headers };
      } catch (err) {
        const errMsg = `Could not reach remote device ${targetRec.peer.name}: ${err instanceof Error ? err.message : String(err)}`;
        if (isToolCall) {
          this._updateActivity(actId, { outcome: "error", durationMs: Date.now() - started, detail: errMsg });
        }
        return {
          response: isNotification
            ? null
            : {
                jsonrpc: "2.0",
                id: reqId,
                error: {
                  code: -32004,
                  message: errMsg,
                },
              },
          headers,
        };
      }
    }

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
      const requestedAgentId =
        typeof toolArgs.agent_id === "string" ? toolArgs.agent_id.trim() : "";

      let agent: AgentSession | undefined;
      if (toolName === "establish") {
        agent = this._getOrCreateAgentForEstablish(toolArgs, transportSid);
      } else if (requestedAgentId) {
        agent = this.agents.get(requestedAgentId);
        if (!agent) {
          const actId = crypto.randomBytes(6).toString("hex");
          const msg =
            `Unknown or closed agent_id '${requestedAgentId}'. ` +
            "Call `establish` with `{}` (or `{ name: \"...\" }`) first to receive a valid `agent_id`.";
          this._recordActivity({
            id: actId,
            timestamp: tsNow(),
            toolName,
            summary: summarizeArgs(toolName, toolArgs),
            argsJson: capArgsJson(toolArgs),
            outcome: "blocked",
            durationMs: 0,
            detail: `Unknown agent_id '${requestedAgentId}'.`,
            agentId: requestedAgentId,
          });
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
      } else if (transportSid && this.sessionDefaultAgent.has(transportSid)) {
        agent = this.agents.get(this.sessionDefaultAgent.get(transportSid)!);
      } else if (this.agents.size === 1) {
        agent = Array.from(this.agents.values())[0];
      }

      if (agent) {
        agent.lastSeenAt = Date.now();
      }

      // Explicit Session Establish Gate: each agent/session must establish before calling other tools.
      if (toolName !== "establish" && !(agent ? agent.established : this.sessionEstablished)) {
        const actId = crypto.randomBytes(6).toString("hex");
        const msg =
          `Session not established for current workspace (${this.config.rootDir}, epoch ${this.workspaceEpoch}). ` +
          "Call `establish` with `{}` first to receive your `agent_id`, Antigravity global directives, workspace context, and registered `/skill` CLI commands before calling any other tool.";
        this._recordActivity({
          id: actId,
          timestamp: tsNow(),
          toolName,
          summary: summarizeArgs(toolName, toolArgs),
          argsJson: capArgsJson(toolArgs),
          outcome: "blocked",
          durationMs: 0,
          detail: "Blocked until establish() runs for the current session.",
          agentId: agent?.id,
          agentName: agent?.name,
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
      const stopHeartbeat = this._startProgressHeartbeat(progressToken, toolName, transportSid);

      let result: ToolResult;
      try {
        result =
          toolName === "parallel"
            ? await this._executeParallelTool(toolArgs, agent)
            : await this._executeSingleGatedTool(toolName, toolArgs, agent);
      } finally {
        stopHeartbeat();
      }

      if (toolName === "establish" && !result.isError) {
        this.sessionEstablished = true;
        if (agent) agent.established = true;
        this.onActivityChange?.();
      }

      await this._attachEphemeralShotUrls(result as unknown as Record<string, unknown>, isProxiedHop);
      await this._attachLocalMediaFiles(result, isProxiedHop);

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
    transportSid = "",
  ): () => void {
    if (progressToken === undefined || progressToken === "") {
      return () => undefined;
    }
    let progress = 0;
    const timer = setInterval(() => {
      const targetStreams =
        transportSid && this.sseStreamsBySession.get(transportSid)?.size
          ? this.sseStreamsBySession.get(transportSid)!
          : this.sseStreams;
      if (targetStreams.size === 0) return;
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
      for (const stream of targetStreams) {
        if (stream.destroyed || stream.writableEnded) {
          targetStreams.delete(stream);
          this.sseStreams.delete(stream);
          continue;
        }
        try {
          stream.write(frame);
        } catch {
          targetStreams.delete(stream);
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
    agent?: AgentSession,
  ): Promise<ToolResult> {
    const actId = crypto.randomBytes(6).toString("hex");
    const started = Date.now();
    const summary = summarizeArgs(toolName, toolArgs);
    const effectiveRootDir = agent?.cwd || this.config.rootDir;
    const effectiveAllowedDirs = agent?.allowedDirs || this.sessionAllowedDirs;
    const effectiveCreatedFiles = agent?.createdFiles || this.sessionCreatedFiles;

    this._recordActivity({
      id: actId,
      timestamp: tsNow(),
      toolName,
      summary,
      argsJson: capArgsJson(toolArgs),
      outcome: "pending",
      deviceId: "local",
      deviceName: "This PC",
      agentId: agent?.id,
      agentName: agent?.name,
    });

    const evaluation = evaluateToolCall(toolName, toolArgs, {
      securityMode: this.config.securityMode,
      rootDir: effectiveRootDir,
      unrestricted: this.config.unrestricted,
      sessionAllowedDirs: effectiveAllowedDirs,
      sessionCreatedFiles: effectiveCreatedFiles,
    });
    this.recorder?.boundary("security_gate", {
      toolName,
      agentId: agent?.id,
      action: evaluation.action,
      riskLevel: evaluation.riskLevel,
      reason: evaluation.reason,
      allowScopeDir: evaluation.allowScopeDir,
    });

    if (evaluation.action === "ask") {
      const startEpoch = this.workspaceEpoch;
      const startAgentId = agent?.id;
      const startAgentEstablished = agent?.established;
      const decision = await this.approvals.requestApproval(
        toolName,
        toolArgs,
        evaluation.riskLevel || "review",
        evaluation.reason || "User confirmation required.",
        evaluation.summary || summary,
        90_000,
        evaluation.allowScopeDir,
        agent ? { agentId: agent.id, agentName: agent.name } : undefined,
      );
      const isStale =
        this.workspaceEpoch !== startEpoch ||
        (Boolean(startAgentId) && !this.agents.has(startAgentId!)) ||
        (Boolean(agent) && Boolean(startAgentEstablished) && !agent!.established);
      if (!decision.approved || isStale) {
        const reasonMsg = isStale
          ? "Approval canceled: session or workspace changed before execution."
          : decision.note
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
          content: [
            {
              type: "text",
              text: agent ? `${reasonMsg}\n[agent_id: ${agent.id}]` : reasonMsg,
            },
          ],
        };
      }
      if (decision.allowScopeDir) {
        effectiveAllowedDirs.add(path.resolve(decision.allowScopeDir));
        this.onActivityChange?.();
      }
    }

    const result = await this.toolset.callTool(toolName, toolArgs, {
      workspaceEpoch: this.workspaceEpoch,
      agentId: agent?.id,
      agentName: agent?.name,
      cwd: agent?.cwd,
    });

    if (toolName === "write" && !result.isError) {
      try {
        const created = this.toolset.resolvePath(String(toolArgs.path ?? ""), agent?.cwd);
        const key = process.platform === "win32" ? created.toLowerCase() : created;
        effectiveCreatedFiles.add(key);
      } catch {
        // ignore path resolution failures
      }
    }

    const outcome: ActivityOutcome = result.isError ? "error" : "ok";
    const fullText = result.content
      .map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : c.type === "image" ? "[image]" : ""))
      .filter(Boolean)
      .join("\n");
    this._updateActivity(actId, {
      outcome,
      durationMs: Date.now() - started,
      detail: fullText ? fullText.slice(0, 32000) : undefined,
    });
    this.recorder?.trace("tool_call", [toolName, toolArgs], outcome, result.isError ? fullText : undefined);
    return result;
  }

  private async _executeParallelTool(
    args: Record<string, unknown>,
    agent?: AgentSession,
  ): Promise<ToolResult> {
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

        const childAgentId =
          typeof childArgs.agent_id === "string" ? childArgs.agent_id.trim() : "";
        if (childAgentId && !this.agents.has(childAgentId)) {
          results[idx] = {
            name: childName,
            elapsedMs: Date.now() - itemStart,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text:
                    `Unknown or closed agent_id '${childAgentId}'. ` +
                    'Call `establish` with `{}` (or `{ name: "..." }`) first to receive a valid `agent_id`.',
                },
              ],
            },
          };
          continue;
        }
        const childAgent = childAgentId ? this.agents.get(childAgentId) : agent;
        const res = await this._executeSingleGatedTool(childName, childArgs, childAgent);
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
    const collectedMedia: MediaFileRef[] = [];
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
      if (Array.isArray(r.result._mediaFiles)) {
        collectedMedia.push(...r.result._mediaFiles);
      }
    }

    const footer = agent ? `\n[agent_id: ${agent.id}]` : "";
    outContent.unshift({ type: "text", text: textSections.join("\n\n---\n\n") + footer });
    return {
      isError: anyError,
      content: outContent,
      ...(collectedMedia.length > 0 ? { _mediaFiles: collectedMedia } : {}),
    };
  }
}
