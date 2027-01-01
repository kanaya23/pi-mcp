import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MAX_RPC_RESPONSE_BYTES, proxyMcpRpc } from "../src/main/devices";
import { isTargetForLocalPort, TailscaleManager } from "../src/main/tailscale";
import { TunnelManager } from "../src/main/tunnel";
import {
  buildWindowsSwapScript,
  computeFileSha256,
  downloadAndApplyUpdate,
  makeInitialUpdateState,
  parseSha256Sums,
} from "../src/main/updater";

test("parseSha256Sums parses standard, binary-starred, Windows-path lines and skips comments/invalid lines", () => {
  const hashA = "a".repeat(64);
  const hashB = "B".repeat(64);
  const hashC = "0123456789abcdef".repeat(4);
  const input = [
    "# comment line",
    "",
    `${hashA}  Pi-MCP.exe`,
    `${hashB} *./Pi-MCP-Linux-x86_64.AppImage`,
    `${hashC}  release-assets\\Pi-MCP-Linux-amd64.deb`,
    "not-a-valid-line",
    "1234  short-hash.exe",
  ].join("\n");

  const map = parseSha256Sums(input);
  assert.equal(map.size, 3);
  assert.equal(map.get("pi-mcp.exe"), hashA);
  assert.equal(map.get("pi-mcp-linux-x86_64.appimage"), hashB.toLowerCase());
  assert.equal(map.get("pi-mcp-linux-amd64.deb"), hashC);
});

test("buildWindowsSwapScript includes lock-wait, atomic replace, .bak rollback, and optional SHA-256 verification", () => {
  const sha = "f".repeat(64);
  const ps = buildWindowsSwapScript({
    pidToWait: 4242,
    srcPath: "C:\\Temp\\Pi-MCP.exe",
    dstPath: "C:\\Apps\\Pi-MCP.exe",
    logPath: "C:\\Temp\\update.log",
    expectedSize: 123456,
    expectedSha256: sha,
  });

  assert.match(ps, /\$pidToWait = 4242/);
  assert.match(ps, /\$expectedSize = 123456/);
  assert.match(ps, /Wait-FileUnlocked/);
  assert.match(ps, /\[System\.IO\.File\]::Open\(\$p, 'Open', 'ReadWrite', 'None'\)/);
  assert.match(ps, /\[System\.IO\.File\]::Replace\(\$new, \$dst, \$bak\)/);
  assert.match(ps, /Copy-Item -LiteralPath \$src -Destination \$dst -Force/);
  assert.match(ps, new RegExp(`\\$expectedSha256 = '${sha}'`));
  assert.match(ps, /Get-FileHash -LiteralPath \$new -Algorithm SHA256/);
  assert.match(ps, /rolling back from \$bak/);
  assert.match(ps, /Start-Sleep -Milliseconds 2500/);
  assert.match(ps, /Copy-Item -LiteralPath \$bak -Destination \$dst -Force/);
});

test("isTargetForLocalPort rejects substring collisions and non-loopback hosts", () => {
  assert.equal(isTargetForLocalPort("http://127.0.0.1:3847", 3847), true);
  assert.equal(isTargetForLocalPort("http://localhost:3847/mcp", 3847), true);
  assert.equal(isTargetForLocalPort("http://[::1]:3847", 3847), true);
  assert.equal(isTargetForLocalPort("127.0.0.1:3847", 3847), true);
  assert.equal(isTargetForLocalPort("3847", 3847), true);

  // Substring collisions must NOT match
  assert.equal(isTargetForLocalPort("http://127.0.0.1:13847", 3847), false);
  assert.equal(isTargetForLocalPort("http://127.0.0.1:38470", 3847), false);
  assert.equal(isTargetForLocalPort("http://127.0.0.1:384", 3847), false);

  // Non-loopback host must NOT match
  assert.equal(isTargetForLocalPort("http://192.168.1.10:3847", 3847), false);
  assert.equal(isTargetForLocalPort("https://example.com:3847", 3847), false);
});

test("TailscaleManager._restore443 preserves displacedTarget and skips :8443 teardown on restore failure", async () => {
  const mgr = new TailscaleManager() as unknown as {
    tsPath: string;
    displacedTarget: string;
    _restore443: () => Promise<void>;
  };

  // Point to a non-existent CLI so runTs() returns non-zero exit code
  mgr.tsPath = path.join(os.tmpdir(), "definitely-missing-tailscale-cli-xyz");
  mgr.displacedTarget = "http://127.0.0.1:13847";

  await mgr._restore443();

  // displacedTarget MUST remain intact when :443 restore fails
  assert.equal(mgr.displacedTarget, "http://127.0.0.1:13847");
});

test("TunnelManager.stop() cancels an in-flight _startTailscale() and tears down funnel", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mcp-tunnel-cancel-"));
  try {
    const mgr = new TunnelManager(tmpDir);
    let stopFunnelCalls = 0;
    let resolveFunnel!: (url: string) => void;

    mgr.tailscale.startFunnel = () =>
      new Promise<string>((resolve) => {
        resolveFunnel = resolve;
      });
    mgr.tailscale.stopFunnel = async () => {
      stopFunnelCalls += 1;
    };

    const startPromise = mgr.start(3847, "tailscale");
    // Wait a tick for startFunnel to be invoked
    await new Promise((r) => setTimeout(r, 15));
    await mgr.stop();
    resolveFunnel("https://cancelled.ts.net");

    await assert.rejects(startPromise, /cancelled/i);
    assert.equal(mgr.getActiveProvider(), "");
    assert.equal(stopFunnelCalls, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("proxyMcpRpc enforces response byte cap and defines 32 MB default", async () => {
  assert.equal(MAX_RPC_RESPONSE_BYTES, 32 * 1024 * 1024);

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ payload: "x".repeat(2048) }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  try {
    await assert.rejects(
      proxyMcpRpc(
        `http://127.0.0.1:${addr.port}`,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { maxResponseBytes: 512 },
      ),
      /exceeded maximum allowed size/i,
    );

    const ok = await proxyMcpRpc(
      `http://127.0.0.1:${addr.port}`,
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { maxResponseBytes: 16 * 1024 },
    );
    assert.equal(ok.status, 200);
    assert.equal((ok.body?.payload as string).length, 2048);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("cli.ts rejects invalid --port and --security values with exit code 1", () => {
  const cliPath = path.resolve(__dirname, "..", "src", "main", "cli.js");
  for (const args of [
    ["--port", "abc"],
    ["--port", "99999"],
    ["--port", "0"],
    ["--security", "typo-mode"],
  ]) {
    const res = spawnSync(process.execPath, [cliPath, ...args], {
      encoding: "utf-8",
      timeout: 8_000,
    });
    assert.equal(res.status, 1, `Expected exit 1 for ${args.join(" ")}, got ${res.status}`);
    assert.match(res.stderr, /Invalid --(port|security)/i);
  }
});

test("downloadAndApplyUpdate rejects truncated downloads and SHA-256 mismatches", async () => {
  const origFetch = globalThis.fetch;
  try {
    const payload = Buffer.from("hello-binary-content");
    const wrongHash = "0".repeat(64);
    const actualHash = crypto.createHash("sha256").update(payload).digest("hex");
    assert.notEqual(actualHash, wrongHash);

    // 1. Truncated Content-Length rejection
    globalThis.fetch = (async () =>
      new Response(payload, {
        status: 200,
        headers: { "content-length": String(payload.length + 100) },
      })) as typeof fetch;

    const baseState = {
      ...makeInitialUpdateState("2.7.1-experimental", "experimental", "dev-local"),
      status: "available" as const,
      latestVersion: "2.7.2-experimental",
      latestTag: "v2.7.2-experimental",
      assetName: "test-trunc.bin",
      assetUrl: "https://example.invalid/test-trunc.bin",
    };
    await assert.rejects(
      downloadAndApplyUpdate(baseState, async () => undefined),
      /Incomplete download/i,
    );

    // 2. SHA-256 mismatch rejection
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("SHA256SUMS.txt")) {
        return new Response(`${wrongHash}  test-sha.bin\n`, { status: 200 });
      }
      return new Response(payload, {
        status: 200,
        headers: { "content-length": String(payload.length) },
      });
    }) as typeof fetch;

    const shaState = {
      ...baseState,
      assetName: "test-sha.bin",
      assetUrl: "https://example.invalid/test-sha.bin",
    };
    await assert.rejects(
      downloadAndApplyUpdate(shaState, async () => undefined),
      /SHA-256 verification failed/i,
    );

    // 3. computeFileSha256 sanity check
    const tmpFile = path.join(os.tmpdir(), `pi-mcp-sha-${Date.now()}.bin`);
    fs.writeFileSync(tmpFile, payload);
    try {
      assert.equal(await computeFileSha256(tmpFile), actualHash);
    } finally {
      fs.unlinkSync(tmpFile);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});
