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

export interface TailscalePeerInfo {
  id: string;
  hostName: string;
  dnsName: string;
  ipv4: string;
  os: string;
  online: boolean;
  active: boolean;
  loginName?: string;
}

export interface TailscaleWhoisInfo {
  nodeId: string;
  nodeName: string;
  hostName: string;
  loginName: string;
  displayName: string;
}

export function pickTailscaleIpv4(ips?: string[]): string {
  if (!Array.isArray(ips)) return "";
  for (const raw of ips) {
    const ip = String(raw || "").trim();
    if (/^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return ip;
  }
  return "";
}

export function parseTailscaleStatusPeers(rawJson: string): {
  selfIp: string;
  selfDns: string;
  selfLogin: string;
  peers: TailscalePeerInfo[];
} {
  const parsed = JSON.parse(rawJson) as {
    Self?: {
      DNSName?: string;
      TailscaleIPs?: string[];
      UserID?: number | string;
    };
    User?: Record<string, { LoginName?: string; DisplayName?: string }>;
    Peer?: Record<
      string,
      {
        ID?: string;
        HostName?: string;
        DNSName?: string;
        TailscaleIPs?: string[];
        OS?: string;
        Online?: boolean;
        Active?: boolean;
        UserID?: number | string;
      }
    >;
  };

  const users = parsed.User ?? {};
  const selfUserId = parsed.Self?.UserID !== undefined ? String(parsed.Self.UserID) : "";
  const selfLogin = (selfUserId && users[selfUserId]?.LoginName) || "";
  const selfDns = (parsed.Self?.DNSName ?? "").replace(/\.+$/, "");
  const selfIp = pickTailscaleIpv4(parsed.Self?.TailscaleIPs);

  const peers: TailscalePeerInfo[] = [];
  for (const [key, peer] of Object.entries(parsed.Peer ?? {})) {
    if (!peer) continue;
    const ipv4 = pickTailscaleIpv4(peer.TailscaleIPs);
    if (!ipv4) continue;
    const dnsName = (peer.DNSName ?? "").replace(/\.+$/, "");
    const uid = peer.UserID !== undefined ? String(peer.UserID) : "";
    const loginName = (uid && users[uid]?.LoginName) || "";
    peers.push({
      id: String(peer.ID || key),
      hostName: String(peer.HostName || dnsName.split(".")[0] || ipv4),
      dnsName,
      ipv4,
      os: String(peer.OS || "unknown").toLowerCase(),
      online: Boolean(peer.Online),
      active: Boolean(peer.Active),
      ...(loginName ? { loginName } : {}),
    });
  }

  return { selfIp, selfDns, selfLogin, peers };
}

export function parseTailscaleWhois(rawJson: string): TailscaleWhoisInfo | null {
  if (!rawJson.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson) as {
      Node?: { ID?: string | number; Name?: string; Hostinfo?: { Hostname?: string } };
      UserProfile?: { LoginName?: string; DisplayName?: string };
    };
    const loginName = String(parsed.UserProfile?.LoginName ?? "").trim();
    const nodeName = String(parsed.Node?.Name ?? "").replace(/\.+$/, "").trim();
    const hostName = String(parsed.Node?.Hostinfo?.Hostname ?? "").trim();
    const nodeId = String(parsed.Node?.ID ?? "").trim();
    const displayName = String(parsed.UserProfile?.DisplayName ?? "").trim();
    if (!loginName && !nodeName && !nodeId) return null;
    return { nodeId, nodeName, hostName, loginName, displayName };
  } catch {
    return null;
  }
}

export function isTargetForLocalPort(target: string, localPort: number): boolean {
  const trimmed = String(target || "").trim();
  if (!trimmed || !Number.isInteger(localPort) || localPort < 1 || localPort > 65535) return false;
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) === localPort;
  }
  const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]);
  try {
    const parsed = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
    const host = parsed.hostname.toLowerCase();
    if (!loopbackHosts.has(host)) return false;
    const portNum = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "https:"
        ? 443
        : 80;
    return portNum === localPort;
  } catch {
    return false;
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

  public async getStatusSnapshot(): Promise<{
    selfIp: string;
    selfDns: string;
    selfLogin: string;
    peers: TailscalePeerInfo[];
  }> {
    const ts = this._cli();
    const res = await runTs(ts, ["status", "--json"], 8_000);
    if (res.code !== 0 || !res.stdout.trim()) {
      throw new Error(res.stderr.trim() || "Tailscale is not running or not signed in.");
    }
    return parseTailscaleStatusPeers(res.stdout);
  }

  public async getSelfTailscaleIp(): Promise<string> {
    const snap = await this.getStatusSnapshot();
    return snap.selfIp;
  }

  public async getSelfLoginName(): Promise<string> {
    const snap = await this.getStatusSnapshot();
    return snap.selfLogin;
  }

  public async getTailscalePeers(): Promise<TailscalePeerInfo[]> {
    const snap = await this.getStatusSnapshot();
    return snap.peers;
  }

  public async whoisIp(ip: string): Promise<TailscaleWhoisInfo | null> {
    const cleanIp = String(ip || "").replace(/^::ffff:/i, "").trim();
    if (!cleanIp) return null;
    const ts = this._cli();
    const res = await runTs(ts, ["whois", "--json", cleanIp], 5_000);
    if (res.code !== 0 || !res.stdout.trim()) return null;
    return parseTailscaleWhois(res.stdout);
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
      if (isTargetForLocalPort(target, localPort)) {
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
    const res = await runTs(ts, ["serve", "--bg", `--https=${FUNNEL_PORT}`, "--yes", target], 25_000);
    if (res.code !== 0) {
      console.error(
        `[tailscale] Failed to restore :${FUNNEL_PORT} serve target (${target}): ${(res.stderr || res.stdout).trim() || `exit ${res.code}`}. Keeping :${BACKUP_PORT} backup active.`,
      );
      return;
    }
    await runTs(ts, ["serve", `--https=${BACKUP_PORT}`, "off"], 20_000);
    this.displacedTarget = "";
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
