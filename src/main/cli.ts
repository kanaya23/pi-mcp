import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { DeviceRole, SecurityMode, TunnelProvider } from "../shared/types";
import { encodePairingPayload } from "../shared/pairing";
import { Config } from "./config";
import { detectLocalLanIpv4, getPackageVersion } from "./devices";
import { FlightRecorder } from "./flight_recorder";
import { ApprovalManager } from "./security";
import { PiMCPServer } from "./server";
import { SkillRegistry } from "./skills";
import { TailscaleManager } from "./tailscale";
import { TunnelManager } from "./tunnel";

function parseArgs(argv: string[]): {
  port?: number;
  host?: string;
  rootDir?: string;
  provider?: TunnelProvider;
  securityMode?: SecurityMode;
  role?: DeviceRole;
  tailnet: boolean;
  share?: "lan" | "cloudflare";
  unrestricted?: boolean;
  readOnly?: boolean;
  noFunnel: boolean;
  help: boolean;
} {
  const out: {
    port?: number;
    host?: string;
    rootDir?: string;
    provider?: TunnelProvider;
    securityMode?: SecurityMode;
    role?: DeviceRole;
    tailnet: boolean;
    share?: "lan" | "cloudflare";
    unrestricted?: boolean;
    readOnly?: boolean;
    noFunnel: boolean;
    help: boolean;
  } = { tailnet: false, noFunnel: false, help: false };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out.help = true;
    } else if (a === "--no-funnel" || a === "--local") {
      out.noFunnel = true;
    } else if (a === "--tailnet") {
      out.tailnet = true;
    } else if (a === "--share" && argv[i + 1]) {
      const mode = argv[++i];
      if (mode === "lan" || mode === "cloudflare") out.share = mode;
    } else if (a === "--role" && argv[i + 1]) {
      const r = argv[++i];
      if (r === "controller" || r === "node") out.role = r;
    } else if (a === "--unrestricted") {
      out.unrestricted = true;
    } else if (a === "--read-only") {
      out.readOnly = true;
    } else if (a === "--port" && argv[i + 1]) {
      const rawPort = argv[++i];
      const port = Number(rawPort);
      if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
        console.error(`Invalid --port value "${rawPort}". Expected an integer between 1 and 65535.`);
        process.exit(1);
      }
      out.port = port;
    } else if (a === "--host" && argv[i + 1]) {
      out.host = argv[++i];
    } else if (a === "--root" && argv[i + 1]) {
      out.rootDir = argv[++i];
    } else if (a === "--provider" && argv[i + 1]) {
      out.provider = argv[++i] as TunnelProvider;
    } else if (a === "--security" && argv[i + 1]) {
      const rawMode = argv[++i];
      const validModes: SecurityMode[] = ["turbo", "turbo-guarded", "request-review"];
      if (!validModes.includes(rawMode as SecurityMode)) {
        console.error(
          `Invalid --security value "${rawMode}". Expected one of: ${validModes.join(" | ")}.`,
        );
        process.exit(1);
      }
      out.securityMode = rawMode as SecurityMode;
    }
  }
  return out;
}

function printHelp(): void {
  console.log(`Pi-MCP Headless CLI (v${getPackageVersion()})

Usage: node out/main/cli.js [options]

Options:
  --port <num>          Local HTTP port (default: 3847)
  --host <addr>         Bind host (default: 127.0.0.1)
  --root <dir>          Workspace root directory (default: saved or cwd)
  --provider <name>     Tunnel provider: auto | ngrok | cloudflare | ssh | tailscale | local
  --security <mode>     Security mode: turbo | turbo-guarded | request-review
  --role <role>         Device role: controller | node (default: saved or node)
  --tailnet             Bind private Tailscale IPv4 listener (node role only)
  --share <mode>        Start ephemeral support share: lan | cloudflare
  --unrestricted        Allow full machine access (not jailed to workspace)
  --read-only           Disable write, edit, and bash tools
  --no-funnel           Run locally only without starting a public tunnel
  -h, --help            Show this help message
`);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const config = new Config({
    port: opts.port ?? 3847,
    host: opts.host ?? "127.0.0.1",
    rootDir: opts.rootDir,
    tunnelProvider: opts.noFunnel ? "local" : opts.provider,
    securityMode: opts.securityMode,
    unrestricted: opts.unrestricted,
    readOnly: opts.readOnly,
    role: opts.role,
    tailnetAccessEnabled: opts.tailnet ? true : undefined,
  });

  const recorder = new FlightRecorder(path.join(config.dataDir, "logs"));
  recorder.installCrashHooks(false);

  const skills = new SkillRegistry({
    workspaceRoot: config.rootDir,
    includeGlobalAgentsSkills: config.includeGlobalAgentsSkills,
  });

  const rl = process.stdin.isTTY
    ? readline.createInterface({ input: process.stdin, output: process.stdout })
    : null;

  const approvals = new ApprovalManager({
    onNewRequest: (req) => {
      console.log(
        `\n[APPROVAL REQUIRED] (${req.riskLevel}) ${req.toolName}: ${req.summary}\n  Reason: ${req.reason}`,
      );
      if (rl) {
        rl.question("  Approve? [y/N]: ", (ans) => {
          const ok = /^y(es)?$/i.test(ans.trim());
          approvals.resolveApproval(req.id, ok, ok ? undefined : "Denied from CLI");
        });
      } else {
        console.log(
          "  No interactive TTY attached — request will time out unless running with --security turbo.",
        );
      }
    },
  });

  const server = new PiMCPServer({
    config,
    skills,
    approvals,
    recorder,
  });

  const tunnel = new TunnelManager(config.dataDir);
  const boundPort = await server.start();
  const localUrl = `http://${config.host}:${boundPort}/mcp`;

  console.log(`Pi-MCP Headless Mediator listening on ${localUrl}`);
  console.log(`  OS:           ${process.platform} (${process.arch})`);
  console.log(`  Role:         ${config.role}`);
  console.log(`  Workspace:    ${config.rootDir} (${config.unrestricted ? "FULL PC" : "JAILED"})`);
  console.log(`  Security:     ${config.securityMode}`);
  console.log(`  Client ID:    ${config.clientId}`);
  console.log(`  Passphrase:   ${config.adminPassword}`);
  console.log(`  Bearer Token: ${config.bearerToken}`);
  console.log(`  Logs:         ${recorder.logsDir}`);

  if (opts.tailnet && config.role === "node") {
    try {
      const ts = new TailscaleManager();
      const tsIp = await ts.getSelfTailscaleIp();
      if (tsIp) {
        const tsPort = await server.startRemoteListener(tsIp, "tailscale", boundPort);
        console.log(`  Tailnet Node: http://${tsIp}:${tsPort}/mcp (tailscale whois auth)`);
      } else {
        console.error("[tailnet] No 100.x.y.z Tailscale IPv4 found.");
      }
    } catch (err) {
      console.error(`[tailnet] Failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const shareTunnel = new TunnelManager(config.dataDir);
  if (opts.share && config.role === "node") {
    try {
      const { token, expiresAt } = server.issueEphemeralShareToken();
      let shareUrl = "";
      if (opts.share === "lan") {
        const lanIp = detectLocalLanIpv4();
        if (!lanIp) throw new Error("No LAN IPv4 address detected.");
        const lanPort = await server.startRemoteListener(lanIp, "lan", boundPort);
        shareUrl = `http://${lanIp}:${lanPort}`;
      } else {
        const res = await shareTunnel.start(boundPort, "cloudflare", (n) => console.log(`[share] ${n}`));
        shareUrl = res.publicUrl;
      }
      const code = encodePairingPayload({
        v: 1,
        url: shareUrl,
        token,
        name: os.hostname(),
        os: process.platform,
        transport: opts.share,
        deviceId: config.deviceId,
        expiresAt,
      });
      console.log(`\nSHARE PAIRING CODE (${opts.share}):\n${code}\n`);
    } catch (err) {
      console.error(`[share] Failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!opts.noFunnel && config.tunnelProvider !== "local") {
    try {
      const res = await tunnel.start(
        boundPort,
        config.tunnelProvider,
        (note) => console.log(`[tunnel] ${note}`),
        (prov, code) => {
          console.error(`[tunnel] ${prov} exited unexpectedly (code ${code ?? "null"})`);
        },
        { authToken: config.ngrokAuthToken, domain: config.ngrokDomain },
      );
      config.publicUrl = res.publicUrl;
      if (res.publicUrl) {
        console.log(`\nLIVE MCP URL (${res.activeProvider}): ${res.publicUrl}/mcp\n`);
      }
    } catch (err: unknown) {
      console.error(
        `[tunnel] Failed to start public tunnel: ${err instanceof Error ? err.message : String(err)}`,
      );
      console.error(`[tunnel] Local MCP server remains active at ${localUrl}`);
    }
  }

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log("\nShutting down Pi-MCP Headless...");
    rl?.close();
    await shareTunnel.stop().catch(() => undefined);
    await tunnel.stop().catch(() => undefined);
    await server.stop().catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
