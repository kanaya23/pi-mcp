import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import type { ActiveTunnelProvider, TunnelProvider } from "../shared/types";
import { TailscaleManager } from "./tailscale";

const CLOUDFLARED_WIN_URL =
  "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";
const MIN_CLOUDFLARED_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 8;

const SSH_IGNORED_HOSTS = new Set([
  "admin.localhost.run",
  "localhost.run",
  "dashboard.pinggy.io",
  "pinggy.io",
]);

export function extractTunnelUrl(text: string, kind: "cloudflare" | "ssh"): string | null {
  if (kind === "cloudflare") {
    const matches = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi) ?? [];
    for (const raw of matches) {
      const lower = raw.toLowerCase();
      if (lower === "https://api.trycloudflare.com") continue;
      return lower;
    }
    return null;
  }
  const matches =
    text.match(/https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:lhr\.life|pinggy-free\.link|pinggy\.net|localhost\.run)/gi) ??
    [];
  for (const raw of matches) {
    const lower = raw.toLowerCase();
    try {
      const host = new URL(lower).hostname.toLowerCase();
      if (SSH_IGNORED_HOSTS.has(host)) continue;
      return lower;
    } catch {
      continue;
    }
  }
  return null;
}

export interface HealthProbeResult {
  ok: boolean;
  status: number;
  detail: string;
}

export function probeTunnelHealth(baseUrl: string, timeoutMs = 8_000): Promise<HealthProbeResult> {
  return new Promise((resolve) => {
    let urlObj: URL;
    try {
      urlObj = new URL("/health", baseUrl);
    } catch {
      resolve({ ok: false, status: 0, detail: `Invalid URL: ${baseUrl}` });
      return;
    }
    const client = urlObj.protocol === "http:" ? http : https;
    const req = client.get(
      urlObj,
      {
        timeout: timeoutMs,
        headers: {
          "User-Agent": "Pi-MCP-Mediator/2.1.1",
          Accept: "application/json",
          "Cache-Control": "no-cache",
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c: Buffer) => {
          if (body.length < 4096) body += c.toString("utf-8");
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status === 200) {
            try {
              const parsed = JSON.parse(body) as { status?: string };
              if (parsed.status === "ok") {
                resolve({ ok: true, status, detail: "ok" });
                return;
              }
            } catch {
              // non-JSON 200 (e.g. captive portal / warning page)
            }
          }
          const is1033 = status === 530 || /error\s*1033|argo\s*tunnel/i.test(body);
          const detail = is1033
            ? "Cloudflare Error 1033 (tunnel edge not connected)"
            : `HTTP ${status}${body ? `: ${body.replace(/\s+/g, " ").trim().slice(0, 100)}` : ""}`;
          resolve({ ok: false, status, detail });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, status: 0, detail: "Health probe timed out" });
    });
    req.on("error", (err) => {
      resolve({ ok: false, status: 0, detail: err.message });
    });
  });
}

export function checkTcpReachable(host: string, port: number, timeoutMs = 2_500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host, port });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.on("connect", () => finish(true));
    sock.on("error", () => finish(false));
  });
}

async function isCloudflareEdgeReachable(): Promise<boolean> {
  const results = await Promise.all([
    checkTcpReachable("region1.v2.argotunnel.com", 7844, 2_500),
    checkTcpReachable("region2.v2.argotunnel.com", 7844, 2_500),
  ]);
  return results.some(Boolean);
}

function findOnPath(names: string[]): string | null {
  const rawPath = process.env.PATH || process.env.Path || "";
  for (const dir of rawPath.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = path.join(trimmed, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function findCloudflaredCli(dataDir?: string): string | null {
  const candidates: string[] = [];
  if (process.env.PI_MCP_CLOUDFLARED_PATH) {
    candidates.push(process.env.PI_MCP_CLOUDFLARED_PATH);
  }
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    candidates.push(path.join(process.env.PORTABLE_EXECUTABLE_DIR, "cloudflared.exe"));
  }
  candidates.push(path.join(path.dirname(process.execPath), "cloudflared.exe"));
  if (dataDir) {
    candidates.push(path.join(dataDir, "bin", "cloudflared.exe"));
  }
  if (process.platform === "win32") {
    candidates.push(
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "cloudflared", "cloudflared.exe"),
      path.join(process.env.ProgramFiles || "C:\\Program Files", "cloudflared", "cloudflared.exe"),
    );
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return findOnPath(process.platform === "win32" ? ["cloudflared.exe", "cloudflared"] : ["cloudflared"]);
}

export function findSshCli(): string | null {
  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    const builtIn = path.join(sysRoot, "System32", "OpenSSH", "ssh.exe");
    if (fs.existsSync(builtIn)) return builtIn;
  }
  return findOnPath(process.platform === "win32" ? ["ssh.exe", "ssh"] : ["ssh"]);
}

function downloadFileWithRedirects(
  url: string,
  destPath: string,
  onProgress?: (note: string) => void,
  redirectsLeft = MAX_REDIRECTS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === "http:" ? http : https;
    const req = client.get(
      parsed,
      {
        headers: {
          "User-Agent": "Pi-MCP-Mediator/2.1.1",
          Accept: "*/*",
        },
        timeout: 30_000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error("Too many redirects while downloading cloudflared."));
            return;
          }
          const nextUrl = new URL(res.headers.location, url).toString();
          downloadFileWithRedirects(nextUrl, destPath, onProgress, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`cloudflared download failed with HTTP ${status}`));
          return;
        }

        const totalBytes = Number(res.headers["content-length"] || 0);
        let received = 0;
        let lastPct = -10;
        let lastMb = -5;
        const out = fs.createWriteStream(destPath);

        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (!onProgress) return;
          if (totalBytes > 0) {
            const pct = Math.floor((received / totalBytes) * 100);
            if (pct - lastPct >= 10 || pct === 100) {
              lastPct = pct;
              onProgress(`Downloading cloudflared (${pct}%)...`);
            }
          } else {
            const mb = received / (1024 * 1024);
            if (mb - lastMb >= 5) {
              lastMb = mb;
              onProgress(`Downloading cloudflared (${mb.toFixed(1)} MB)...`);
            }
          }
        });

        out.on("error", (err) => {
          req.destroy();
          reject(err);
        });
        res.on("error", (err) => {
          out.destroy();
          reject(err);
        });
        out.on("finish", () => {
          out.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        });
        res.pipe(out);
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error("Timed out downloading cloudflared."));
    });
    req.on("error", reject);
  });
}

export async function ensureCloudflaredCli(
  dataDir: string,
  onProgress?: (note: string) => void,
): Promise<string> {
  const existing = findCloudflaredCli(dataDir);
  if (existing) return existing;
  if (process.platform !== "win32") {
    throw new Error("cloudflared is not installed on PATH.");
  }

  const binDir = path.join(dataDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const targetPath = path.join(binDir, "cloudflared.exe");
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;

  onProgress?.("Downloading portable cloudflared...");
  try {
    await downloadFileWithRedirects(CLOUDFLARED_WIN_URL, tmpPath, onProgress);
    const stat = fs.statSync(tmpPath);
    if (stat.size < MIN_CLOUDFLARED_BYTES) {
      throw new Error(`Downloaded cloudflared binary looks incomplete (${stat.size} bytes).`);
    }
    fs.renameSync(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function terminateChild(child: ChildProcess | null): void {
  if (!child) return;
  const pid = child.pid;
  if (process.platform === "win32" && pid) {
    try {
      spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        windowsHide: true,
        stdio: "ignore",
      });
      return;
    } catch {
      // fall through to kill()
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
}

export interface TunnelStartResult {
  publicUrl: string;
  activeProvider: ActiveTunnelProvider;
}

export class TunnelManager {
  public readonly tailscale = new TailscaleManager();
  private readonly dataDir: string;
  private activeChild: ChildProcess | null = null;
  private activeProvider: ActiveTunnelProvider = "";

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  public getActiveProvider(): ActiveTunnelProvider {
    return this.activeProvider;
  }

  private async _waitForHealthyTunnel(
    publicUrl: string,
    label: string,
    maxWaitMs: number,
    onProgress?: (note: string) => void,
    isChildAlive?: () => boolean,
    initialDelayMs = 0,
  ): Promise<void> {
    if (initialDelayMs > 0) {
      onProgress?.(`Waiting for ${label} DNS propagation...`);
      await new Promise((r) => setTimeout(r, initialDelayMs));
    }
    const deadline = Date.now() + maxWaitMs;
    let attempt = 0;
    let lastDetail = "not reachable";

    while (Date.now() < deadline) {
      if (isChildAlive && !isChildAlive()) {
        throw new Error(`${label} exited before becoming healthy (${lastDetail}).`);
      }
      attempt += 1;
      onProgress?.(`Verifying ${label} (${attempt})...`);
      const res = await probeTunnelHealth(publicUrl, Math.min(7_000, Math.max(1_500, deadline - Date.now())));
      if (res.ok) return;
      lastDetail = res.detail;
      if (Date.now() >= deadline) break;
      const retryMs = /ENOTFOUND/i.test(res.detail) ? 3_000 : 1_500;
      await new Promise((r) => setTimeout(r, retryMs));
    }

    throw new Error(`${label} health check failed: ${lastDetail}`);
  }

  private _spawnAndWaitForUrl(
    exe: string,
    args: string[],
    kind: "cloudflare" | "ssh",
    label: string,
    timeoutMs: number,
    requireRegisteredLine: boolean,
    onProgress?: (note: string) => void,
    onExit?: (code: number | null) => void,
  ): Promise<{ publicUrl: string; child: ChildProcess }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let outputTail = "";
      let foundUrl: string | null = null;
      let registered = !requireRegisteredLine;

      // Keep stdin piped for SSH tunnels so pinggy-443 / localhost.run do not exit on EOF
      const child = spawn(exe, args, {
        windowsHide: true,
        stdio: kind === "ssh" ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      });
      this.activeChild = child;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (this.activeChild === child) this.activeChild = null;
        terminateChild(child);
        const reason = foundUrl && !registered
          ? `edge connector never registered (Error 1033: outbound TCP 7844 likely blocked on this network). Use SSH (443) or Auto mode`
          : `timed out waiting for tunnel URL (${Math.round(timeoutMs / 1000)}s)`;
        reject(new Error(`${label}: ${reason}.`));
      }, timeoutMs);
      timer.unref?.();

      const tryResolve = () => {
        if (settled || !foundUrl || !registered) return;
        settled = true;
        clearTimeout(timer);
        resolve({ publicUrl: foundUrl, child });
      };

      const inspect = (chunk: Buffer) => {
        const text = chunk.toString("utf-8");
        outputTail = (outputTail + text).slice(-8000);
        if (settled) return;

        if (!foundUrl) {
          const url = extractTunnelUrl(outputTail, kind);
          if (url) {
            foundUrl = url;
            if (!registered) {
              onProgress?.(`Waiting for ${label} edge registration...`);
            }
          }
        }
        if (!registered && /Registered tunnel connection/i.test(outputTail)) {
          registered = true;
        }
        tryResolve();
      };

      child.stdout?.on("data", inspect);
      child.stderr?.on("data", inspect);

      child.on("error", (err) => {
        if (this.activeChild === child) this.activeChild = null;
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });

      child.on("close", (code) => {
        if (this.activeChild === child) this.activeChild = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const snippet = outputTail.replace(/\s+/g, " ").trim().slice(-240);
          reject(new Error(`${label} exited early (code ${code ?? "null"})${snippet ? `: ${snippet}` : ""}`));
          return;
        }
        onExit?.(code);
      });
    });
  }

  private async _startCloudflare(
    localPort: number,
    onProgress?: (note: string) => void,
    onUnexpectedExit?: (code: number | null) => void,
  ): Promise<TunnelStartResult> {
    const exe = await ensureCloudflaredCli(this.dataDir, onProgress);
    onProgress?.("Connecting Cloudflare quick tunnel (TCP 7844)...");
    const args = [
      "tunnel",
      "--url",
      `http://127.0.0.1:${localPort}`,
      "--no-autoupdate",
      "--protocol",
      "http2",
      "--edge-ip-version",
      "4",
    ];
    const { publicUrl, child } = await this._spawnAndWaitForUrl(
      exe,
      args,
      "cloudflare",
      "Cloudflare",
      15_000,
      true,
      onProgress,
      onUnexpectedExit,
    );
    try {
      await this._waitForHealthyTunnel(
        publicUrl,
        "Cloudflare",
        18_000,
        onProgress,
        () => this.activeChild === child && child.exitCode === null,
        2_500,
      );
    } catch (err) {
      if (this.activeChild === child) this.activeChild = null;
      terminateChild(child);
      throw err;
    }
    this.activeProvider = "cloudflare";
    return { publicUrl, activeProvider: "cloudflare" };
  }

  private async _startSshEndpoint(
    endpointLabel: string,
    args: string[],
    onProgress?: (note: string) => void,
    onUnexpectedExit?: (code: number | null) => void,
  ): Promise<TunnelStartResult> {
    const sshExe = findSshCli();
    if (!sshExe) {
      throw new Error("Windows OpenSSH (ssh.exe) not found on this machine.");
    }
    onProgress?.(`Connecting ${endpointLabel}...`);
    const { publicUrl, child } = await this._spawnAndWaitForUrl(
      sshExe,
      args,
      "ssh",
      endpointLabel,
      25_000,
      false,
      onProgress,
      onUnexpectedExit,
    );
    try {
      await this._waitForHealthyTunnel(
        publicUrl,
        endpointLabel,
        15_000,
        onProgress,
        () => this.activeChild === child && child.exitCode === null,
      );
    } catch (err) {
      if (this.activeChild === child) this.activeChild = null;
      terminateChild(child);
      throw err;
    }
    this.activeProvider = "ssh";
    return { publicUrl, activeProvider: "ssh" };
  }

  private async _startSsh(
    localPort: number,
    onProgress?: (note: string) => void,
    onUnexpectedExit?: (code: number | null) => void,
  ): Promise<TunnelStartResult> {
    const errors: string[] = [];

    // 1. Pinggy over TCP 443 (works even when campus/corporate Wi-Fi blocks outbound SSH port 22)
    try {
      return await this._startSshEndpoint(
        "SSH tunnel (pinggy:443)",
        [
          "-p",
          "443",
          "-T",
          "-o",
          "StrictHostKeyChecking=no",
          "-o",
          "UserKnownHostsFile=NUL",
          "-o",
          "BatchMode=yes",
          "-o",
          "ServerAliveInterval=30",
          "-o",
          "ServerAliveCountMax=3",
          "-o",
          "ExitOnForwardFailure=yes",
          "-o",
          "ConnectTimeout=12",
          "-R",
          `0:127.0.0.1:${localPort}`,
          "a.pinggy.io",
        ],
        onProgress,
        onUnexpectedExit,
      );
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    // 2. localhost.run fallback (port 22)
    try {
      return await this._startSshEndpoint(
        "SSH tunnel (localhost.run)",
        [
          "-T",
          "-o",
          "StrictHostKeyChecking=no",
          "-o",
          "UserKnownHostsFile=NUL",
          "-o",
          "BatchMode=yes",
          "-o",
          "ServerAliveInterval=30",
          "-o",
          "ServerAliveCountMax=3",
          "-o",
          "ExitOnForwardFailure=yes",
          "-o",
          "ConnectTimeout=12",
          "-R",
          `80:127.0.0.1:${localPort}`,
          "nokey@localhost.run",
        ],
        onProgress,
        onUnexpectedExit,
      );
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    throw new Error(errors.join(" | "));
  }

  private async _startTailscale(
    localPort: number,
    onProgress?: (note: string) => void,
  ): Promise<TunnelStartResult> {
    onProgress?.("Starting Tailscale Funnel...");
    const publicUrl = await this.tailscale.startFunnel(localPort);
    this.activeProvider = "tailscale";
    return { publicUrl, activeProvider: "tailscale" };
  }

  public async start(
    localPort: number,
    provider: TunnelProvider,
    onProgress?: (note: string) => void,
    onUnexpectedExit?: (provider: ActiveTunnelProvider, code: number | null) => void,
  ): Promise<TunnelStartResult> {
    await this.stop();

    if (provider === "local") {
      this.activeProvider = "local";
      return { publicUrl: "", activeProvider: "local" };
    }
    if (provider === "tailscale") {
      return this._startTailscale(localPort, onProgress);
    }
    if (provider === "cloudflare") {
      return this._startCloudflare(localPort, onProgress, (code) => onUnexpectedExit?.("cloudflare", code));
    }
    if (provider === "ssh") {
      return this._startSsh(localPort, onProgress, (code) => onUnexpectedExit?.("ssh", code));
    }

    // auto: Tailscale (if signed in) -> Cloudflare (only if TCP 7844 reachable) -> SSH (pinggy:443 -> localhost.run)
    const errors: string[] = [];
    if (await this.tailscale.hasActiveLogin()) {
      try {
        return await this._startTailscale(localPort, onProgress);
      } catch (err) {
        errors.push(`Tailscale: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    onProgress?.("Checking Cloudflare edge reachability (TCP 7844)...");
    const cfEdgeOpen = await isCloudflareEdgeReachable();
    if (cfEdgeOpen) {
      try {
        return await this._startCloudflare(localPort, onProgress, (code) => onUnexpectedExit?.("cloudflare", code));
      } catch (err) {
        errors.push(`Cloudflare: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      errors.push("Cloudflare: TCP 7844 blocked on this network, switching to SSH (443)");
    }

    try {
      return await this._startSsh(localPort, onProgress, (code) => onUnexpectedExit?.("ssh", code));
    } catch (err) {
      errors.push(`SSH: ${err instanceof Error ? err.message : String(err)}`);
    }

    throw new Error(
      `No public tunnel could start (${errors.join(" | ")}). Local server is still running at http://127.0.0.1:${localPort}/mcp`,
    );
  }

  public async stop(): Promise<void> {
    const child = this.activeChild;
    this.activeChild = null;
    if (child) {
      terminateChild(child);
    }
    if (this.activeProvider === "tailscale") {
      await this.tailscale.stopFunnel();
    }
    this.activeProvider = "";
  }
}
