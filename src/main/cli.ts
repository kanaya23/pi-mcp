import path from "node:path";
import readline from "node:readline";
import type { SecurityMode, TunnelProvider } from "../shared/types";
import { Config } from "./config";
import { FlightRecorder } from "./flight_recorder";
import { ApprovalManager } from "./security";
import { PiMCPServer } from "./server";
import { SkillRegistry } from "./skills";
import { TunnelManager } from "./tunnel";

function parseArgs(argv: string[]): {
  port?: number;
  host?: string;
  rootDir?: string;
  provider?: TunnelProvider;
  securityMode?: SecurityMode;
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
    unrestricted?: boolean;
    readOnly?: boolean;
    noFunnel: boolean;
    help: boolean;
  } = { noFunnel: false, help: false };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out.help = true;
    } else if (a === "--no-funnel" || a === "--local") {
      out.noFunnel = true;
    } else if (a === "--unrestricted") {
      out.unrestricted = true;
    } else if (a === "--read-only") {
      out.readOnly = true;
    } else if (a === "--port" && argv[i + 1]) {
      out.port = Number(argv[++i]);
    } else if (a === "--host" && argv[i + 1]) {
      out.host = argv[++i];
    } else if (a === "--root" && argv[i + 1]) {
      out.rootDir = argv[++i];
    } else if (a === "--provider" && argv[i + 1]) {
      out.provider = argv[++i] as TunnelProvider;
    } else if (a === "--security" && argv[i + 1]) {
      out.securityMode = argv[++i] as SecurityMode;
    }
  }
  return out;
}

function printHelp(): void {
  console.log(`Pi-MCP Headless CLI (v2.4.0)

Usage: node out/main/cli.js [options]

Options:
  --port <num>          Local HTTP port (default: 3847)
  --host <addr>         Bind host (default: 127.0.0.1)
  --root <dir>          Workspace root directory (default: saved or cwd)
  --provider <name>     Tunnel provider: auto | ngrok | cloudflare | ssh | tailscale | local
  --security <mode>     Security mode: turbo | turbo-guarded | request-review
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
  console.log(`  Workspace:    ${config.rootDir} (${config.unrestricted ? "FULL PC" : "JAILED"})`);
  console.log(`  Security:     ${config.securityMode}`);
  console.log(`  Client ID:    ${config.clientId}`);
  console.log(`  Passphrase:   ${config.adminPassword}`);
  console.log(`  Bearer Token: ${config.bearerToken}`);
  console.log(`  Logs:         ${recorder.logsDir}`);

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
