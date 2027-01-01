import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Config } from "../src/main/config";
import { OAuthStore } from "../src/main/oauth";
import { ApprovalManager, detectDestructiveBash, evaluateToolCall } from "../src/main/security";

function makeTempConfig(): { tmpDir: string; rootDir: string; dataDir: string; config: Config; cleanup: () => void } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mcp-s1-"));
  const rootDir = path.join(tmpDir, "workspace");
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const config = new Config(
    {
      host: "127.0.0.1",
      port: 0,
      rootDir,
      dataDir,
      authMode: "oauth",
      securityMode: "turbo-guarded",
    },
    false,
  );
  return {
    tmpDir,
    rootDir,
    dataDir,
    config,
    cleanup: () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // best-effort temp cleanup
      }
    },
  };
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

test("BH1-006: isInsideDir handles drive/filesystem roots without double separator", () => {
  const root = process.platform === "win32" ? "C:\\" : "/";
  const child = process.platform === "win32" ? "C:\\Users\\demo\\file.txt" : "/tmp/demo/file.txt";
  const evalWrite = evaluateToolCall(
    "write",
    { path: child },
    { securityMode: "turbo-guarded", rootDir: root, unrestricted: true },
  );
  assert.equal(evalWrite.action, "allow");

  const evalRead = evaluateToolCall(
    "read",
    { path: child },
    { securityMode: "request-review", rootDir: root, unrestricted: true },
  );
  assert.equal(evalRead.action, "allow");

  const evalBash = evaluateToolCall(
    "bash",
    { command: "echo ok", cwd: path.dirname(child) },
    { securityMode: "turbo-guarded", rootDir: root, unrestricted: true },
  );
  assert.equal(evalBash.action, "allow");
});

test("BH1-007: DESTRUCTIVE_BASH_PATTERNS catches PowerShell Remove-Item aliases with PS flags", () => {
  for (const cmd of [
    "del -Recurse -Force .\\dir",
    "erase -Recurse -Force .\\dir",
    "rd -Recurse -Force .\\dir",
    "rmdir -Recurse -Force .\\dir",
    "ri -Recurse -Force .\\dir",
    "ri -r -f .\\dir",
    "del -f .\\file.txt",
    "Remove-Item -Recurse -Force .\\dir",
  ]) {
    assert.ok(detectDestructiveBash(cmd), `Expected destructive match for: ${cmd}`);
  }
  assert.equal(detectDestructiveBash("del .\\single.txt"), null);
  assert.equal(detectDestructiveBash("ri .\\single.txt"), null);
  assert.equal(detectDestructiveBash("Get-ChildItem -Recurse"), null);
});

test("BH3-002: evaluateToolCall gates screenshot save_path in turbo-guarded mode", () => {
  const h = makeTempConfig();
  try {
    const inside = path.join(h.rootDir, "shots", "ok.png");
    const outside = path.join(h.tmpDir, "outside.png");
    const sensitive = path.join(h.rootDir, ".env");

    assert.equal(
      evaluateToolCall("screenshot", {}, { securityMode: "turbo-guarded", rootDir: h.rootDir, unrestricted: false }).action,
      "allow",
    );
    assert.equal(
      evaluateToolCall(
        "screenshot",
        { save_path: inside },
        { securityMode: "turbo-guarded", rootDir: h.rootDir, unrestricted: false },
      ).action,
      "allow",
    );
    assert.equal(
      evaluateToolCall(
        "screenshot",
        { save_path: outside },
        { securityMode: "turbo-guarded", rootDir: h.rootDir, unrestricted: false },
      ).action,
      "ask",
    );
    assert.equal(
      evaluateToolCall(
        "screenshot",
        { save_path: sensitive },
        { securityMode: "turbo-guarded", rootDir: h.rootDir, unrestricted: false },
      ).action,
      "ask",
    );
  } finally {
    h.cleanup();
  }
});

test("BH2-003 helper: ApprovalManager.cancelByAgent cancels only matching agent requests", async () => {
  const mgr = new ApprovalManager();
  const pA1 = mgr.requestApproval("bash", { command: "rm -rf a" }, "destructive", "r", "s", 5000, undefined, {
    agentId: "id-a",
  });
  const pB1 = mgr.requestApproval("bash", { command: "rm -rf b" }, "destructive", "r", "s", 5000, undefined, {
    agentId: "id-b",
  });

  const cancelled = mgr.cancelByAgent("id-a", "Agent A closed");
  assert.equal(cancelled, 1);

  const dA1 = await pA1;
  assert.equal(dA1.approved, false);
  assert.equal(dA1.note, "Agent A closed");
  assert.equal(mgr.listPending().length, 1);
  assert.equal(mgr.listPending()[0].agentId, "id-b");

  mgr.resolveApproval(mgr.listPending()[0].id, true);
  const dB1 = await pB1;
  assert.equal(dB1.approved, true);
});

test("BH1-001: validateAuthorizeRequest and buildRedirectUrl guard client_id and redirect_uri", () => {
  const h = makeTempConfig();
  try {
    const store = new OAuthStore(h.config);
    const client = store.registerClient({
      client_name: "Demo Client",
      redirect_uris: ["https://client.example/cb", "myapp://oauth-cb"],
      token_endpoint_auth_method: "none",
    });

    assert.equal(store.validateAuthorizeRequest("unknown-client", "https://client.example/cb").ok, false);
    assert.equal(store.validateAuthorizeRequest(client.client_id, "https://attacker.example/cb").ok, false);
    assert.equal(store.validateAuthorizeRequest(client.client_id, "javascript:alert(1)").ok, false);
    assert.equal(store.validateAuthorizeRequest(client.client_id, "not-a-url").ok, false);
    assert.equal(store.validateAuthorizeRequest(client.client_id, "https://client.example/cb").ok, true);
    assert.equal(store.validateAuthorizeRequest(client.client_id, "myapp://oauth-cb").ok, true);

    assert.throws(() => store.buildRedirectUrl("", { code: "abc" }), /Invalid redirect_uri/);
    assert.throws(() => store.buildRedirectUrl("not-a-url", { code: "abc" }), /Invalid redirect_uri/);
    assert.equal(
      store.buildRedirectUrl("https://client.example/cb", { code: "abc", state: "s1" }),
      "https://client.example/cb?code=abc&state=s1",
    );
  } finally {
    h.cleanup();
  }
});

test("BH1-002: exchangeToken enforces client_id, client_secret, and redirect_uri binding even when omitted", () => {
  const h = makeTempConfig();
  try {
    const store = new OAuthStore(h.config);
    const client = store.registerClient({
      client_name: "Confidential Client",
      redirect_uris: ["https://client.example/cb"],
      token_endpoint_auth_method: "client_secret_post",
    });
    assert.ok(client.client_secret);

    const { verifier, challenge } = pkcePair();

    // Missing client_id must be rejected
    const code1 = store.issueAuthCode({
      client_id: client.client_id,
      redirect_uri: "https://client.example/cb",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const [s1] = store.exchangeToken({
      grant_type: "authorization_code",
      code: code1,
      redirect_uri: "https://client.example/cb",
      code_verifier: verifier,
    });
    assert.equal(s1, 400);

    // Wrong/missing client_secret must be rejected with 401
    const code2 = store.issueAuthCode({
      client_id: client.client_id,
      redirect_uri: "https://client.example/cb",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const [s2] = store.exchangeToken({
      grant_type: "authorization_code",
      code: code2,
      client_id: client.client_id,
      redirect_uri: "https://client.example/cb",
      code_verifier: verifier,
    });
    assert.equal(s2, 401);

    // Omitted redirect_uri must be rejected when bound on code
    const code3 = store.issueAuthCode({
      client_id: client.client_id,
      redirect_uri: "https://client.example/cb",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const [s3] = store.exchangeToken({
      grant_type: "authorization_code",
      code: code3,
      client_id: client.client_id,
      client_secret: client.client_secret,
      code_verifier: verifier,
    });
    assert.equal(s3, 400);

    // Proper request succeeds and yields refresh_token bound to confidential client
    const code4 = store.issueAuthCode({
      client_id: client.client_id,
      redirect_uri: "https://client.example/cb",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const [s4, tok4] = store.exchangeToken({
      grant_type: "authorization_code",
      code: code4,
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uri: "https://client.example/cb",
      code_verifier: verifier,
    });
    assert.equal(s4, 200);
    const rt = String(tok4.refresh_token);

    // refresh_token with omitted client_id must be rejected
    const [r1] = store.exchangeToken({ grant_type: "refresh_token", refresh_token: rt });
    assert.equal(r1, 400);

    // refresh_token with missing client_secret must be rejected
    const [r2] = store.exchangeToken({
      grant_type: "refresh_token",
      refresh_token: rt,
      client_id: client.client_id,
    });
    assert.equal(r2, 401);

    // refresh_token with valid credentials succeeds
    const [r3] = store.exchangeToken({
      grant_type: "refresh_token",
      refresh_token: rt,
      client_id: client.client_id,
      client_secret: client.client_secret,
    });
    assert.equal(r3, 200);
  } finally {
    h.cleanup();
  }
});

test("BH1-003: PKCE rejects non-S256 methods and requires code_challenge for public clients", () => {
  const h = makeTempConfig();
  try {
    const store = new OAuthStore(h.config);
    const client = store.registerClient({
      client_name: "Public Client",
      redirect_uris: ["https://public.example/cb"],
      token_endpoint_auth_method: "none",
    });

    assert.equal(
      store.validateAuthorizeRequest(client.client_id, "https://public.example/cb", {
        codeChallenge: "abc",
        codeChallengeMethod: "plain",
      }).ok,
      false,
    );
    assert.equal(
      store.validateAuthorizeRequest(client.client_id, "https://public.example/cb", {
        codeChallenge: "",
        codeChallengeMethod: "S256",
      }).ok,
      false,
    );
    assert.equal(
      store.validateAuthorizeRequest(client.client_id, "https://public.example/cb", {
        codeChallenge: "valid-challenge",
        codeChallengeMethod: "S256",
      }).ok,
      true,
    );

    assert.throws(
      () =>
        store.issueAuthCode({
          client_id: client.client_id,
          redirect_uri: "https://public.example/cb",
          code_challenge: "abc",
          code_challenge_method: "plain",
        }),
      /S256/,
    );
  } finally {
    h.cleanup();
  }
});

test("BH1-004 & BH1-005: registerClient caps clients/URIs and refresh tokens expire and prune", () => {
  const h = makeTempConfig();
  try {
    const store = new OAuthStore(h.config);

    // Cap redirect_uris count (20) and length (2048), dropping invalid URLs
    const tooManyUris = [
      "not-a-url",
      `https://too-long.example/${"a".repeat(2100)}`,
      ...Array.from({ length: 30 }, (_, i) => `https://ok.example/cb-${i}`),
    ];
    const bounded = store.registerClient({ client_name: "Many URIs", redirect_uris: tooManyUris });
    assert.equal(bounded.redirect_uris.length, 20);
    assert.ok(bounded.redirect_uris.every((u) => u.startsWith("https://ok.example/")));

    // Cap dynamic clients at 100 while preserving static client
    for (let i = 0; i < 110; i += 1) {
      store.registerClient({ client_name: `DCR-${i}`, redirect_uris: ["https://ok.example/cb"] });
    }
    const dynamicCount = Object.values(store.clients).filter((c) => !c.static).length;
    assert.equal(dynamicCount, 100);
    assert.ok(store.clients[h.config.clientId]?.static);

    // Expired refresh token rejected and pruned from oauth_state.json
    const { verifier, challenge } = pkcePair();
    const code = store.issueAuthCode({
      client_id: bounded.client_id,
      redirect_uri: bounded.redirect_uris[0],
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const [status, tok] = store.exchangeToken({
      grant_type: "authorization_code",
      code,
      client_id: bounded.client_id,
      redirect_uri: bounded.redirect_uris[0],
      code_verifier: verifier,
    });
    assert.equal(status, 200);
    const rt = String(tok.refresh_token);
    assert.ok((store.refreshTokens[rt].expires_at ?? 0) > Date.now() / 1000);

    // Force expiration
    store.refreshTokens[rt].expires_at = Date.now() / 1000 - 10;
    const [expStatus] = store.exchangeToken({
      grant_type: "refresh_token",
      refresh_token: rt,
      client_id: bounded.client_id,
    });
    assert.equal(expStatus, 400);
    assert.equal(store.refreshTokens[rt], undefined);

    const savedState = JSON.parse(fs.readFileSync(h.config.statePath, "utf-8")) as {
      refresh_tokens: Record<string, unknown>;
    };
    assert.equal(savedState.refresh_tokens[rt], undefined);
  } finally {
    h.cleanup();
  }
});

test("BH1-008: Config._loadOrInitCredentials handles non-object JSON without crashing", () => {
  for (const raw of ["null", "[]", '"hello"', "42", "true"]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mcp-cfg-"));
    try {
      const rootDir = path.join(tmpDir, "ws");
      const dataDir = path.join(tmpDir, "data");
      fs.mkdirSync(rootDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, "config.json"), raw, "utf-8");

      const cfg = new Config({ rootDir, dataDir }, false);
      assert.ok(cfg.clientId.startsWith("pi-mcp-"));
      assert.ok(cfg.clientSecret.length > 0);
      assert.ok(cfg.bearerToken.length > 0);
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
});
