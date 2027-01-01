import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Config } from "../src/main/config";
import { ApprovalManager } from "../src/main/security";
import { capArgsJson, PiMCPServer } from "../src/main/server";
import { SkillRegistry } from "../src/main/skills";

async function httpReq(
  port: number,
  method: string,
  reqPath: string,
  body?: string | Buffer,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function createTestServer(opts?: {
  securityMode?: "turbo" | "turbo-guarded" | "request-review";
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mcp-s2-"));
  const rootDir = path.join(tmpDir, "workspace");
  const dataDir = path.join(tmpDir, "data");
  const geminiHome = path.join(tmpDir, "gemini");
  const agentsHome = path.join(tmpDir, "agents");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(geminiHome, { recursive: true });
  fs.mkdirSync(agentsHome, { recursive: true });

  const config = new Config({ dataDir, rootDir, host: "127.0.0.1", port: 0 });
  if (opts?.securityMode) config.securityMode = opts.securityMode;
  config.unrestricted = false;

  const skills = new SkillRegistry({
    workspaceRoot: rootDir,
    includeGlobalAgentsSkills: false,
    geminiHome,
    agentsHome,
  });
  const approvals = new ApprovalManager();
  const server = new PiMCPServer({ config, skills, approvals });
  const port = await server.start();
  const token = server.issueEphemeralShareToken().token;

  const cleanup = async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { tmpDir, rootDir, dataDir, config, skills, approvals, server, port, token, cleanup };
}

test("BH2-001: oversized form POST returns 413 Payload Too Large", async () => {
  const h = await createTestServer();
  try {
    const bigPayload = JSON.stringify({ client_name: "x".repeat(200 * 1024) });
    const res = await httpReq(h.port, "POST", "/oauth/register", bigPayload, {
      "Content-Type": "application/json",
    });
    assert.equal(res.status, 413);
    const json = JSON.parse(res.body.toString("utf-8")) as { error: string };
    assert.equal(json.error, "payload_too_large");

    const bigForm = "password=" + "a".repeat(200 * 1024);
    const res2 = await httpReq(h.port, "POST", "/pair/unlock", bigForm, {
      "Content-Type": "application/x-www-form-urlencoded",
    });
    assert.equal(res2.status, 413);
  } finally {
    await h.cleanup();
  }
});

test("BH2-002: /oauth/authorize rejects unknown client_id, unregistered redirect_uri, malformed URL, and disallowed schemes", async () => {
  const h = await createTestServer();
  try {
    // Unknown client_id on GET
    const getUnknown = await httpReq(
      h.port,
      "GET",
      "/oauth/authorize?client_id=unknown-client&redirect_uri=https://evil.example/cb",
    );
    assert.equal(getUnknown.status, 400);
    assert.equal(
      (JSON.parse(getUnknown.body.toString("utf-8")) as { error: string }).error,
      "invalid_client",
    );

    // Register valid client
    const reg = h.server.oauth.registerClient({
      client_name: "Valid Client",
      redirect_uris: ["https://allowed.example/callback"],
      token_endpoint_auth_method: "none",
    });
    const clientId = reg.client_id;

    // Deny with unregistered redirect_uri must return 400 instead of 302 open redirect
    const denyEvil = await httpReq(
      h.port,
      "POST",
      "/oauth/authorize",
      new URLSearchParams({
        client_id: clientId,
        redirect_uri: "https://attacker.example/steal",
        decision: "deny",
        state: "s1",
      }).toString(),
      { "Content-Type": "application/x-www-form-urlencoded" },
    );
    assert.equal(denyEvil.status, 400);

    // Malformed redirect_uri must return 400 instead of 500
    const badUrl = await httpReq(
      h.port,
      "POST",
      "/oauth/authorize",
      new URLSearchParams({
        client_id: clientId,
        redirect_uri: "not-a-valid-url",
        decision: "approve",
        password: h.config.adminPassword,
      }).toString(),
      { "Content-Type": "application/x-www-form-urlencoded" },
    );
    assert.equal(badUrl.status, 400);

    // Disallowed javascript: scheme must return 400
    const jsScheme = await httpReq(
      h.port,
      "GET",
      `/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("javascript:alert(1)")}`,
    );
    assert.equal(jsScheme.status, 400);

    // Missing redirect_uri on approve must return 400 instead of 500
    const missingRedirect = await httpReq(
      h.port,
      "POST",
      "/oauth/authorize",
      new URLSearchParams({
        client_id: clientId,
        decision: "approve",
        password: h.config.adminPassword,
      }).toString(),
      { "Content-Type": "application/x-www-form-urlencoded" },
    );
    assert.equal(missingRedirect.status, 400);

    // Registered client + exact registered redirect_uri works
    const okApprove = await httpReq(
      h.port,
      "POST",
      "/oauth/authorize",
      new URLSearchParams({
        client_id: clientId,
        redirect_uri: "https://allowed.example/callback",
        decision: "approve",
        password: h.config.adminPassword,
        state: "ok",
      }).toString(),
      { "Content-Type": "application/x-www-form-urlencoded" },
    );
    assert.equal(okApprove.status, 302);
    assert.ok(String(okApprove.headers.location || "").startsWith("https://allowed.example/callback?"));
  } finally {
    await h.cleanup();
  }
});

test("BH2-003: bumpWorkspaceEpoch and resetSession cancel pending approvals and stale approval aborts", async () => {
  const h = await createTestServer({ securityMode: "request-review" });
  try {
    // Establish session
    const estRes = await httpReq(
      h.port,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "establish", arguments: { name: "s2-agent" } },
      }),
      {
        Authorization: `Bearer ${h.token}`,
        "Content-Type": "application/json",
      },
    );
    assert.equal(estRes.status, 200);
    const estText = (JSON.parse(estRes.body.toString("utf-8")) as {
      result: { content: Array<{ text: string }> };
    }).result.content[0].text;
    const match = estText.match(/agent_id:\s*`([^`]+)`/);
    assert.ok(match, "Expected agent_id in establish response");
    const agentId = match[1];

    // Queue a pending approval via requestApproval and verify bumpWorkspaceEpoch cancels it
    const p1 = h.approvals.requestApproval("write", { path: "a.txt" }, "review", "reason", "sum", 30_000);
    assert.equal(h.approvals.listPending().length, 1);
    h.server.bumpWorkspaceEpoch();
    const d1 = await p1;
    assert.equal(d1.approved, false);
    assert.equal(h.approvals.listPending().length, 0);

    // Verify full resetSession cancels pending approval
    const p2 = h.approvals.requestApproval("write", { path: "b.txt" }, "review", "reason", "sum", 30_000);
    assert.equal(h.approvals.listPending().length, 1);
    h.server.resetSession();
    const d2 = await p2;
    assert.equal(d2.approved, false);
    assert.equal(h.approvals.listPending().length, 0);

    // Re-establish and verify stale approval after closeAgent aborts execution
    const estRes2 = await httpReq(
      h.port,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "establish", arguments: { name: "stale-agent" } },
      }),
      {
        Authorization: `Bearer ${h.token}`,
        "Content-Type": "application/json",
      },
    );
    const estText2 = (JSON.parse(estRes2.body.toString("utf-8")) as {
      result: { content: Array<{ text: string }> };
    }).result.content[0].text;
    const staleAgentId = estText2.match(/agent_id:\s*`([^`]+)`/)![1];

    const targetFile = path.join(h.rootDir, "should-not-exist.txt");
    const callPromise = httpReq(
      h.port,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "write",
          arguments: { agent_id: staleAgentId, path: targetFile, content: "nope" },
        },
      }),
      {
        Authorization: `Bearer ${h.token}`,
        "Content-Type": "application/json",
      },
    );

    // Wait briefly for approval request to be registered
    await new Promise((r) => setTimeout(r, 80));
    const pending = h.approvals.listPending();
    assert.equal(pending.length, 1);
    h.server.closeAgent(staleAgentId);
    h.approvals.resolveApproval(pending[0].id, true);
    const callRes = await callPromise;
    assert.equal(callRes.status, 200);
    const callJson = JSON.parse(callRes.body.toString("utf-8")) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(callJson.result.isError, true);
    assert.match(callJson.result.content[0].text, /Approval canceled/i);
    assert.equal(fs.existsSync(targetFile), false);
    assert.notEqual(agentId, staleAgentId);
  } finally {
    await h.cleanup();
  }
});

test("BH2-004: concurrent non-Range GET /shot requests cannot bypass one-time download", async () => {
  const h = await createTestServer();
  try {
    const tmpFile = path.join(h.tmpDir, "big.bin");
    const data = Buffer.alloc(1024 * 1024, 0x42);
    fs.writeFileSync(tmpFile, data);
    const shot = h.server.registerEphemeralFile(tmpFile, "application/octet-stream", data.length, { deleteFileOnRemove: true });
    const reqPath = shot.path;

    // Fire two concurrent non-Range GET requests
    const [r1, r2] = await Promise.all([
      httpReq(h.port, "GET", reqPath),
      httpReq(h.port, "GET", reqPath),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.equal(statuses[0], 200);
    assert.ok(statuses[1] === 410 || statuses[1] === 404, `Expected 410 or 404, got ${statuses[1]}`);

    // Verify Range requests still work on a fresh shot
    const smallBuf = Buffer.from("0123456789abcdef");
    const shot2 = h.server.registerEphemeralShot(smallBuf, "image/png");
    const reqPath2 = shot2.path;
    const part1 = await httpReq(h.port, "GET", reqPath2, undefined, { Range: "bytes=0-7" });
    assert.equal(part1.status, 206);
    assert.equal(part1.body.toString("ascii"), "01234567");
    const part2 = await httpReq(h.port, "GET", reqPath2, undefined, { Range: "bytes=8-15" });
    assert.equal(part2.status, 206);
    assert.equal(part2.body.toString("ascii"), "89abcdef");
    // Now fully covered, shot should be burned
    await new Promise((r) => setTimeout(r, 30));
    const afterBurn = await httpReq(h.port, "GET", reqPath2);
    assert.equal(afterBurn.status, 404);
  } finally {
    await h.cleanup();
  }
});

test("BH2-005: JSON-RPC batch handles null and primitive elements with -32600 instead of 500", async () => {
  const h = await createTestServer();
  try {
    const res = await httpReq(
      h.port,
      "POST",
      "/mcp",
      JSON.stringify([null, 123, "bad", [], { jsonrpc: "2.0", id: 7, method: "ping" }]),
      {
        Authorization: `Bearer ${h.token}`,
        "Content-Type": "application/json",
      },
    );
    assert.equal(res.status, 200);
    const items = JSON.parse(res.body.toString("utf-8")) as Array<{
      id: number | null;
      error?: { code: number; message: string };
      result?: Record<string, unknown>;
    }>;
    assert.equal(items.length, 5);
    for (let i = 0; i < 4; i += 1) {
      assert.equal(items[i].id, null);
      assert.equal(items[i].error?.code, -32600);
    }
    assert.equal(items[4].id, 7);
    assert.deepEqual(items[4].result, {});
  } finally {
    await h.cleanup();
  }
});

test("BH2-006: parallel tool rejects unknown or closed child agent_id instead of falling back", async () => {
  const h = await createTestServer({ securityMode: "turbo" });
  try {
    const estRes = await httpReq(
      h.port,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "establish", arguments: { name: "parent" } },
      }),
      {
        Authorization: `Bearer ${h.token}`,
        "Content-Type": "application/json",
      },
    );
    const estText = (JSON.parse(estRes.body.toString("utf-8")) as {
      result: { content: Array<{ text: string }> };
    }).result.content[0].text;
    const parentId = estText.match(/agent_id:\s*`([^`]+)`/)![1];

    const parRes = await httpReq(
      h.port,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "parallel",
          arguments: {
            agent_id: parentId,
            calls: [
              {
                name: "find",
                arguments: { agent_id: "id-9999", path: h.rootDir, pattern: "*" },
              },
            ],
          },
        },
      }),
      {
        Authorization: `Bearer ${h.token}`,
        "Content-Type": "application/json",
      },
    );
    assert.equal(parRes.status, 200);
    const json = JSON.parse(parRes.body.toString("utf-8")) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(json.result.isError, true);
    assert.match(json.result.content[0].text, /Unknown or closed agent_id 'id-9999'/);
  } finally {
    await h.cleanup();
  }
});

test("BH2-007: capArgsJson caps argsJson at 12,000 chars while detail stays at 32,000 chars", async () => {
  const big = { content: "x".repeat(25_000) };
  const capped = capArgsJson(big);
  assert.ok(capped.length <= 12_000);
  assert.ok(capped.endsWith("... [truncated]"));

  const h = await createTestServer({ securityMode: "turbo" });
  try {
    const estRes = await httpReq(
      h.port,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "establish", arguments: { name: "args-cap" } },
      }),
      {
        Authorization: `Bearer ${h.token}`,
        "Content-Type": "application/json",
      },
    );
    const estText = (JSON.parse(estRes.body.toString("utf-8")) as {
      result: { content: Array<{ text: string }> };
    }).result.content[0].text;
    const agentId = estText.match(/agent_id:\s*`([^`]+)`/)![1];

    const bigText = "L".repeat(26_000);
    const filePath = path.join(h.rootDir, "large.txt");
    await httpReq(
      h.port,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "write",
          arguments: { agent_id: agentId, path: filePath, content: bigText },
        },
      }),
      {
        Authorization: `Bearer ${h.token}`,
        "Content-Type": "application/json",
      },
    );
    const writeAct = h.server.listActivities().find((a) => a.toolName === "write");
    assert.ok(writeAct);
    assert.ok(writeAct.argsJson.length <= 12_000);
    assert.ok(writeAct.argsJson.endsWith("... [truncated]"));

    // Read it back and ensure detail is NOT truncated below 32,000 chars
    await httpReq(
      h.port,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "read",
          arguments: { agent_id: agentId, path: filePath },
        },
      }),
      {
        Authorization: `Bearer ${h.token}`,
        "Content-Type": "application/json",
      },
    );
    const readAct = h.server.listActivities().find((a) => a.toolName === "read");
    assert.ok(readAct?.detail);
    assert.ok(readAct.detail.length > 25_000, `Expected detail > 25000, got ${readAct.detail.length}`);
  } finally {
    await h.cleanup();
  }
});

test("BH2-008: pairCookies expires, caps size at 200, and clears on stop()", async () => {
  const h = await createTestServer();
  try {
    const internal = h.server as unknown as {
      pairCookies: Map<string, number>;
      _hasValidPairCookie: (req: http.IncomingMessage) => boolean;
    };
    assert.ok(internal.pairCookies instanceof Map);

    // Expired cookie is rejected and pruned
    internal.pairCookies.set("expired-tok", Date.now() - 1000);
    const fakeReq = { headers: { cookie: "pi_pair_session=expired-tok" } } as unknown as http.IncomingMessage;
    assert.equal(internal._hasValidPairCookie(fakeReq), false);
    assert.equal(internal.pairCookies.has("expired-tok"), false);

    // Unlock cap at 200
    for (let i = 0; i < 205; i += 1) {
      const unlock = await httpReq(
        h.port,
        "POST",
        "/pair/unlock",
        new URLSearchParams({ password: h.config.adminPassword }).toString(),
        { "Content-Type": "application/x-www-form-urlencoded" },
      );
      assert.equal(unlock.status, 303);
    }
    assert.ok(internal.pairCookies.size <= 200);
  } finally {
    await h.cleanup();
  }
  const internalAfter = h.server as unknown as { pairCookies: Map<string, number> };
  assert.equal(internalAfter.pairCookies.size, 0);
});

test("BH2-009: DELETE /mcp cleans up sessionDefaultAgent and ends open SSE streams", async () => {
  const h = await createTestServer();
  try {
    // Initialize session
    const initRes = await httpReq(
      h.port,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
      {
        Authorization: `Bearer ${h.token}`,
        "Content-Type": "application/json",
      },
    );
    const sid = String(initRes.headers["mcp-session-id"] || "");
    assert.ok(sid.length > 0);

    // Establish under that session
    await httpReq(
      h.port,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "establish", arguments: { name: "sse-agent" } },
      }),
      {
        Authorization: `Bearer ${h.token}`,
        "Content-Type": "application/json",
        "Mcp-Session-Id": sid,
      },
    );

    // Open SSE stream for session
    const sseEnded = new Promise<void>((resolve) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: h.port,
          method: "GET",
          path: "/mcp",
          headers: {
            Authorization: `Bearer ${h.token}`,
            Accept: "text/event-stream",
            "Mcp-Session-Id": sid,
          },
        },
        (res) => {
          res.on("end", () => resolve());
          res.resume();
        },
      );
      req.end();
    });

    await new Promise((r) => setTimeout(r, 60));
    const internal = h.server as unknown as {
      sessionDefaultAgent: Map<string, string>;
      sseStreamsBySession: Map<string, Set<http.ServerResponse>>;
    };
    assert.equal(internal.sessionDefaultAgent.has(sid), true);
    assert.equal(internal.sseStreamsBySession.has(sid), true);

    // DELETE with surrounding whitespace to test trim()
    const delRes = await httpReq(h.port, "DELETE", "/mcp", undefined, {
      Authorization: `Bearer ${h.token}`,
      "Mcp-Session-Id": `  ${sid}  `,
    });
    assert.equal(delRes.status, 204);
    await sseEnded;

    assert.equal(internal.sessionDefaultAgent.has(sid), false);
    assert.equal(internal.sseStreamsBySession.has(sid), false);
  } finally {
    await h.cleanup();
  }
});
