import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const FUNNEL_PORT = 443;
const BACKUP_PORT = 8443;

export function findTailscaleCli(): string {
  const candidates =
    process.platform === "win32"
      ? [
          path.join(process.env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe"),
          path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Tailscale", "tailscale.exe"),
        ]
      : ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/snap/bin/tailscale"];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "tailscale";
}

async function runTs(ts: string, args: string[], timeout = 25_000): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(ts, args, {
      timeout,
      windowsHide: true,
      encoding: "utf-8",
    });
    return { code: 0, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "",
    };
  }
}

export class TailscaleManager {
  private tsPath: string | null = null;
  private displacedTarget = "";
  private funnelActive = false;

  private _cli(): string {
    if (!this.tsPath) {
      this.tsPath = findTailscaleCli();
    }
    return this.tsPath;
  }

  public async hasActiveLogin(): Promise<boolean> {
    const cli = this._cli();
    if (cli === "tailscale") {
      // Quick PATH check via status command with tight timeout
    } else if (!fs.existsSync(cli)) {
      return false;
    }
    const res = await runTs(cli, ["status", "--json"], 4_000);
    if (res.code !== 0 || !res.stdout.trim()) return false;
    try {
      const parsed = JSON.parse(res.stdout) as { BackendState?: string; Self?: { DNSName?: string } };
      return parsed.BackendState === "Running" && Boolean((parsed.Self?.DNSName ?? "").replace(/\.+$/, ""));
    } catch {
      return false;
    }
  }

  public async detectDnsName(): Promise<string> {
    const ts = this._cli();
    const res = await runTs(ts, ["status", "--json"], 20_000);
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || "Tailscale status failed. Ensure Tailscale is installed and signed in.");
    }
    const parsed = JSON.parse(res.stdout) as { Self?: { DNSName?: string } };
    const dns = (parsed.Self?.DNSName ?? "").replace(/\.+$/, "");
    if (!dns) {
      throw new Error("Could not detect Tailscale MagicDNS name. Enable MagicDNS in Tailscale.");
    }
    return dns;
  }

  private async _serveHandlers(): Promise<Record<string, string>> {
    const ts = this._cli();
    const res = await runTs(ts, ["serve", "status", "--json"], 20_000);
    if (res.code !== 0 || !res.stdout.trim()) return {};
    try {
      const parsed = JSON.parse(res.stdout) as {
        Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
      };
      const out: Record<string, string> = {};
      for (const [hostport, cfg] of Object.entries(parsed.Web ?? {})) {
        for (const h of Object.values(cfg?.Handlers ?? {})) {
          if (h?.Proxy) {
            out[hostport] = h.Proxy;
          }
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  private async _migrate443(localPort: number): Promise<void> {
    const ts = this._cli();
    const handlers = await this._serveHandlers();
    for (const [hostport, target] of Object.entries(handlers)) {
      if (!hostport.endsWith(":443")) continue;
      if (target.includes(String(localPort))) {
        await runTs(ts, ["funnel", `--https=${FUNNEL_PORT}`, "off"], 20_000);
        this.displacedTarget = "";
        return;
      }
      await runTs(ts, ["serve", `--https=${BACKUP_PORT}`, "off"], 20_000);
      const stage = await runTs(
        ts,
        ["serve", "--bg", `--https=${BACKUP_PORT}`, "--yes", target],
        25_000,
      );
      if (stage.code !== 0) {
        throw new Error(
          `Could not move private serve (${target}) to :${BACKUP_PORT}: ${(stage.stderr || stage.stdout).trim()}`,
        );
      }
      await runTs(ts, ["serve", `--https=${FUNNEL_PORT}`, "off"], 20_000);
      this.displacedTarget = target;
      return;
    }
    this.displacedTarget = "";
  }

  private async _restore443(): Promise<void> {
    if (!this.displacedTarget) return;
    const ts = this._cli();
    const target = this.displacedTarget;
    this.displacedTarget = "";
    await runTs(ts, ["serve", "--bg", `--https=${FUNNEL_PORT}`, "--yes", target], 25_000);
    await runTs(ts, ["serve", `--https=${BACKUP_PORT}`, "off"], 20_000);
  }

  public async startFunnel(localPort: number): Promise<string> {
    const ts = this._cli();
    const dns = await this.detectDnsName();
    await this._migrate443(localPort);
    const res = await runTs(
      ts,
      ["funnel", "--bg", `--https=${FUNNEL_PORT}`, "--yes", String(localPort)],
      45_000,
    );
    if (res.code !== 0) {
      await this._restore443().catch(() => undefined);
      const rawErr = (res.stderr || res.stdout).trim() || `Tailscale funnel exited with code ${res.code}`;
      const linuxPermHint =
        process.platform === "linux" && /permission denied|operator|must be run as root|access denied/i.test(rawErr)
          ? ' (Linux hint: run "sudo tailscale set --operator=$USER" once to allow non-root Funnel control.)'
          : "";
      throw new Error(`${rawErr}${linuxPermHint}`);
    }
    this.funnelActive = true;
    return `https://${dns}`;
  }

  public async stopFunnel(): Promise<void> {
    if (!this.funnelActive && !this.displacedTarget) return;
    const ts = this._cli();
    try {
      if (this.funnelActive) {
        await runTs(ts, ["funnel", `--https=${FUNNEL_PORT}`, "off"], 20_000);
        this.funnelActive = false;
      }
    } finally {
      await this._restore443().catch(() => undefined);
    }
  }
}
