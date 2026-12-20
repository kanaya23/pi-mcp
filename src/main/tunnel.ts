import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { ActiveTunnelProvider, TunnelProvider } from "../shared/types";
import { TailscaleManager } from "./tailscale";

const CLOUDFLARED_WIN_URL =
  "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";
const MIN_CLOUDFLARED_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 8;

export function extractTunnelUrl(text: string, kind: "cloudflare" | "ssh"): string | null {
  if (kind === "cloudflare") {
    const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    return match ? match[0].toLowerCase() : null;
  }
  const match = text.match(/https:\/\/[a-z0-9-]+\.(?:lhr\.life|localhost\.run)/i);
  return match ? match[0].toLowerCase() : null;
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
          "User-Agent": "Pi-MCP-Mediator/2.1",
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

  private _spawnAndWaitForUrl(
    exe: string,
    args: string[],
    kind: "cloudflare" | "ssh",
    timeoutMs: number,
    onExit?: (code: number | null) => void,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let outputTail = "";

      const child = spawn(exe, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.activeChild = child;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (this.activeChild === child) this.activeChild = null;
        terminateChild(child);
        reject(new Error(`Timed out waiting for ${kind} tunnel URL (${Math.round(timeoutMs / 1000)}s).`));
      }, timeoutMs);
      timer.unref?.();

      const inspect = (chunk: Buffer) => {
        const text = chunk.toString("utf-8");
        outputTail = (outputTail + text).slice(-6000);
        if (settled) return;
        const url = extractTunnelUrl(outputTail, kind);
        if (url) {
          settled = true;
          clearTimeout(timer);
          resolve(url);
        }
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
          reject(new Error(`${kind} tunnel exited early (code ${code ?? "null"})${snippet ? `: ${snippet}` : ""}`));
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
    onProgress?.("Connecting Cloudflare quick tunnel (TCP 443)...");
    const args = [
      "tunnel",
      "--url",
      `http://127.0.0.1:${localPort}`,
      "--no-autoupdate",
      "--protocol",
      "http2",
    ];
    const publicUrl = await this._spawnAndWaitForUrl(exe, args, "cloudflare", 35_000, onUnexpectedExit);
    this.activeProvider = "cloudflare";
    return { publicUrl, activeProvider: "cloudflare" };
  }

  private async _startSsh(
    localPort: number,
    onProgress?: (note: string) => void,
    onUnexpectedExit?: (code: number | null) => void,
  ): Promise<TunnelStartResult> {
    const sshExe = findSshCli();
    if (!sshExe) {
      throw new Error("Windows OpenSSH (ssh.exe) not found on this machine.");
    }
    onProgress?.("Connecting SSH tunnel (localhost.run)...");
    const args = [
      "-T",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=NUL",
      "-o",
      "ServerAliveInterval=30",
      "-o",
      "ServerAliveCountMax=3",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ConnectTimeout=15",
      "-R",
      `80:127.0.0.1:${localPort}`,
      "nokey@localhost.run",
    ];
    const publicUrl = await this._spawnAndWaitForUrl(sshExe, args, "ssh", 30_000, onUnexpectedExit);
    this.activeProvider = "ssh";
    return { publicUrl, activeProvider: "ssh" };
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

    // auto: Tailscale (if installed + signed in) -> Cloudflare Quick Tunnel (http2 TCP 443) -> SSH (localhost.run)
    const errors: string[] = [];
    if (await this.tailscale.hasActiveLogin()) {
      try {
        return await this._startTailscale(localPort, onProgress);
      } catch (err) {
        errors.push(`Tailscale: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    try {
      return await this._startCloudflare(localPort, onProgress, (code) => onUnexpectedExit?.("cloudflare", code));
    } catch (err) {
      errors.push(`Cloudflare: ${err instanceof Error ? err.message : String(err)}`);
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
