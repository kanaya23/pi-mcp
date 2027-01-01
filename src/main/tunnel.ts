import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ActiveTunnelProvider, TunnelProvider } from "../shared/types";
import { TailscaleManager } from "./tailscale";

const execFileAsync = promisify(execFile);

const CLOUDFLARED_WIN_URL =
  "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";
const MIN_CLOUDFLARED_BYTES = 5 * 1024 * 1024;
const NGROK_WIN_ZIP_URL =
  "https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-windows-amd64.zip";
const MIN_NGROK_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 8;

function linuxDownloadArch(): "amd64" | "arm64" {
  return process.arch === "arm64" ? "arm64" : "amd64";
}

function getCloudflaredLinuxUrl(): string {
  return `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${linuxDownloadArch()}`;
}

function getNgrokLinuxTgzUrl(): string {
  return `https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-${linuxDownloadArch()}.tgz`;
}

const SSH_IGNORED_HOSTS = new Set([
  "admin.localhost.run",
  "localhost.run",
  "dashboard.pinggy.io",
  "pinggy.io",
]);

export interface NgrokOptions {
  authToken?: string;
  domain?: string;
}

export function extractTunnelUrl(
  text: string,
  kind: "cloudflare" | "ssh" | "ngrok",
  expectedDomain?: string,
): string | null {
  if (kind === "cloudflare") {
    const matches = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi) ?? [];
    for (const raw of matches) {
      const lower = raw.toLowerCase();
      if (lower === "https://api.trycloudflare.com") continue;
      return lower;
    }
    return null;
  }
  if (kind === "ngrok") {
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const obj = JSON.parse(trimmed) as { msg?: string; url?: string };
        if (typeof obj.url === "string" && obj.url.startsWith("https://")) {
          if (obj.msg === "started tunnel" || /ngrok/i.test(obj.url)) {
            return obj.url.replace(/\/+$/, "").toLowerCase();
          }
        }
      } catch {
        // ignore partial JSON line
      }
    }
    if (expectedDomain) {
      const cleanDom = expectedDomain.replace(/^https?:\/\//i, "").split("/")[0].trim().toLowerCase();
      if (cleanDom) {
        const escaped = cleanDom.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const m = text.match(new RegExp(`https://${escaped}`, "i"));
        if (m) return m[0].toLowerCase();
      }
    }
    const matches =
      text.match(/https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ngrok(?:-free)?\.(?:app|dev|io)/gi) ?? [];
    if (matches.length > 0 && matches[0]) {
      return matches[0].toLowerCase();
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

export function detectNgrokFatalError(text: string): string | null {
  if (/ERR_NGROK_4018/i.test(text) || /authtoken is required|requires a verified account/i.test(text)) {
    return "ngrok requires a free authtoken. Paste it in Settings -> Tunnel provider -> ngrok, or run `ngrok config add-authtoken <token>`.";
  }
  if (/ERR_NGROK_108/i.test(text)) {
    return "Another ngrok agent session is already running on this account. Stop it or use SSH/Auto.";
  }
  if (/ERR_NGROK_3200/i.test(text)) {
    return "ngrok endpoint error (ERR_NGROK_3200). Check your static domain in Settings.";
  }
  if (/ERR_NGROK_105|ERR_NGROK_106|ERR_NGROK_107|authentication failed/i.test(text)) {
    return "ngrok authentication failed. Verify your authtoken in Settings.";
  }
  if (/ERR_NGROK_334/i.test(text)) {
    return "That ngrok endpoint is already online in another session. Stop it or clear the static domain.";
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
          "User-Agent": "Pi-MCP-Mediator/2.2.0",
          Accept: "application/json",
          "Cache-Control": "no-cache",
          "ngrok-skip-browser-warning": "true",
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
  const isWin = process.platform === "win32";
  const binName = isWin ? "cloudflared.exe" : "cloudflared";
  const candidates: string[] = [];
  if (process.env.PI_MCP_CLOUDFLARED_PATH) {
    candidates.push(process.env.PI_MCP_CLOUDFLARED_PATH);
  }
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    candidates.push(path.join(process.env.PORTABLE_EXECUTABLE_DIR, binName));
  }
  if (process.env.APPIMAGE) {
    candidates.push(path.join(path.dirname(process.env.APPIMAGE), binName));
  }
  candidates.push(path.join(path.dirname(process.execPath), binName));
  if (dataDir) {
    candidates.push(path.join(dataDir, "bin", binName));
  }
  if (isWin) {
    candidates.push(
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "cloudflared", "cloudflared.exe"),
      path.join(process.env.ProgramFiles || "C:\\Program Files", "cloudflared", "cloudflared.exe"),
    );
  } else {
    candidates.push("/usr/local/bin/cloudflared", "/usr/bin/cloudflared", "/snap/bin/cloudflared");
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return findOnPath(isWin ? ["cloudflared.exe", "cloudflared"] : ["cloudflared"]);
}

export function findNgrokCli(dataDir?: string): string | null {
  const isWin = process.platform === "win32";
  const binName = isWin ? "ngrok.exe" : "ngrok";
  const candidates: string[] = [];
  if (process.env.PI_MCP_NGROK_PATH) {
    candidates.push(process.env.PI_MCP_NGROK_PATH);
  }
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    candidates.push(path.join(process.env.PORTABLE_EXECUTABLE_DIR, binName));
  }
  if (process.env.APPIMAGE) {
    candidates.push(path.join(path.dirname(process.env.APPIMAGE), binName));
  }
  candidates.push(path.join(path.dirname(process.execPath), binName));
  if (dataDir) {
    candidates.push(path.join(dataDir, "bin", binName));
  }
  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || "";
    const programData = process.env.ProgramData || "C:\\ProgramData";
    if (localAppData) {
      candidates.push(
        path.join(localAppData, "Microsoft", "WinGet", "Links", "ngrok.exe"),
        path.join(localAppData, "ngrok", "ngrok.exe"),
      );
    }
    candidates.push(
      path.join(process.env.ProgramFiles || "C:\\Program Files", "ngrok", "ngrok.exe"),
      path.join(programData, "chocolatey", "bin", "ngrok.exe"),
    );
  } else {
    candidates.push("/usr/local/bin/ngrok", "/usr/bin/ngrok", "/snap/bin/ngrok");
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return findOnPath(isWin ? ["ngrok.exe", "ngrok"] : ["ngrok"]);
}

export function hasLocalNgrokAuthToken(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NGROK_AUTHTOKEN && env.NGROK_AUTHTOKEN.trim().length > 0) {
    return true;
  }
  const home = env.USERPROFILE || os.homedir();
  const localAppData = env.LOCALAPPDATA || "";
  const cfgPaths = [
    ...(localAppData ? [path.join(localAppData, "ngrok", "ngrok.yml")] : []),
    path.join(home, ".config", "ngrok", "ngrok.yml"),
    path.join(home, ".ngrok2", "ngrok.yml"),
  ];
  for (const cfg of cfgPaths) {
    try {
      if (!fs.existsSync(cfg)) continue;
      const content = fs.readFileSync(cfg, "utf-8");
      if (/^\s*authtoken\s*:\s*\S+/m.test(content)) {
        return true;
      }
    } catch {
      // ignore unreadable config
    }
  }
  return false;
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
  label: string,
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
          "User-Agent": "Pi-MCP-Mediator/2.2.0",
          Accept: "*/*",
        },
        timeout: 30_000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error(`Too many redirects while downloading ${label}.`));
            return;
          }
          const nextUrl = new URL(res.headers.location, url).toString();
          downloadFileWithRedirects(nextUrl, destPath, label, onProgress, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`${label} download failed with HTTP ${status}`));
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
              onProgress(`Downloading ${label} (${pct}%)...`);
            }
          } else {
            const mb = received / (1024 * 1024);
            if (mb - lastMb >= 5) {
              lastMb = mb;
              onProgress(`Downloading ${label} (${mb.toFixed(1)} MB)...`);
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
      req.destroy(new Error(`Timed out downloading ${label}.`));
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
  const isWin = process.platform === "win32";
  const isLinux = process.platform === "linux";
  if (!isWin && !isLinux) {
    throw new Error("cloudflared is not installed on PATH.");
  }

  const binDir = path.join(dataDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const targetPath = path.join(binDir, isWin ? "cloudflared.exe" : "cloudflared");
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  const downloadUrl = isWin ? CLOUDFLARED_WIN_URL : getCloudflaredLinuxUrl();

  onProgress?.("Downloading portable cloudflared...");
  try {
    await downloadFileWithRedirects(downloadUrl, tmpPath, "cloudflared", onProgress);
    const stat = fs.statSync(tmpPath);
    if (stat.size < MIN_CLOUDFLARED_BYTES) {
      throw new Error(`Downloaded cloudflared binary looks incomplete (${stat.size} bytes).`);
    }
    if (!isWin) {
      fs.chmodSync(tmpPath, 0o755);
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

export async function ensureNgrokCli(
  dataDir: string,
  onProgress?: (note: string) => void,
): Promise<string> {
  const existing = findNgrokCli(dataDir);
  if (existing) return existing;
  const isWin = process.platform === "win32";
  const isLinux = process.platform === "linux";
  if (!isWin && !isLinux) {
    throw new Error("ngrok is not installed on PATH.");
  }

  const binDir = path.join(dataDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const targetPath = path.join(binDir, isWin ? "ngrok.exe" : "ngrok");
  const tmpArchive = path.join(binDir, `ngrok.${process.pid}.${Date.now()}.${isWin ? "zip" : "tgz"}`);

  onProgress?.("Downloading portable ngrok...");
  try {
    await downloadFileWithRedirects(
      isWin ? NGROK_WIN_ZIP_URL : getNgrokLinuxTgzUrl(),
      tmpArchive,
      "ngrok",
      onProgress,
    );
    onProgress?.("Extracting portable ngrok...");
    if (isWin) {
      const sysRoot = process.env.SystemRoot || "C:\\Windows";
      const tarExe = path.join(sysRoot, "System32", "tar.exe");
      let extracted = false;
      if (fs.existsSync(tarExe)) {
        try {
          await execFileAsync(tarExe, ["-xf", tmpArchive, "-C", binDir], {
            windowsHide: true,
            timeout: 30_000,
          });
          extracted = fs.existsSync(targetPath);
        } catch {
          extracted = false;
        }
      }
      if (!extracted) {
        const psExe = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        const esc = (p: string) => p.replace(/'/g, "''");
        await execFileAsync(
          fs.existsSync(psExe) ? psExe : "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Expand-Archive -LiteralPath '${esc(tmpArchive)}' -DestinationPath '${esc(binDir)}' -Force`,
          ],
          { windowsHide: true, timeout: 45_000 },
        );
      }
    } else {
      await execFileAsync("tar", ["-xzf", tmpArchive, "-C", binDir], {
        timeout: 30_000,
      });
    }
    if (!fs.existsSync(targetPath)) {
      throw new Error(`${path.basename(targetPath)} was not found inside the downloaded archive.`);
    }
    const stat = fs.statSync(targetPath);
    if (stat.size < MIN_NGROK_BYTES) {
      throw new Error(`Extracted ngrok binary looks incomplete (${stat.size} bytes).`);
    }
    if (!isWin) {
      fs.chmodSync(targetPath, 0o755);
    }
    return targetPath;
  } finally {
    try {
      if (fs.existsSync(tmpArchive)) fs.unlinkSync(tmpArchive);
    } catch {
      // ignore cleanup error
    }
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
  } else if (pid) {
    try {
      process.kill(-pid, "SIGTERM");
      return;
    } catch {
      // fall through to direct kill()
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
  private startGeneration = 0;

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
    kind: "cloudflare" | "ssh" | "ngrok",
    label: string,
    timeoutMs: number,
    requireRegisteredLine: boolean,
    onProgress?: (note: string) => void,
    onExit?: (code: number | null) => void,
    opts?: { env?: NodeJS.ProcessEnv; expectedDomain?: string },
  ): Promise<{ publicUrl: string; child: ChildProcess }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let outputTail = "";
      let foundUrl: string | null = null;
      let registered = !requireRegisteredLine;

      // Keep stdin piped for SSH tunnels so pinggy-443 / localhost.run do not exit on EOF
      const child = spawn(exe, args, {
        windowsHide: true,
        detached: process.platform !== "win32",
        env: opts?.env ?? process.env,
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
        outputTail = (outputTail + text).slice(-12000);
        if (settled) return;

        if (kind === "ngrok") {
          const fatalMsg = detectNgrokFatalError(outputTail);
          if (fatalMsg) {
            settled = true;
            clearTimeout(timer);
            if (this.activeChild === child) this.activeChild = null;
            terminateChild(child);
            reject(new Error(fatalMsg));
            return;
          }
        }

        if (!foundUrl) {
          const url = extractTunnelUrl(outputTail, kind, opts?.expectedDomain);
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
          if (kind === "ngrok") {
            const fatalMsg = detectNgrokFatalError(outputTail);
            if (fatalMsg) {
              reject(new Error(fatalMsg));
              return;
            }
          }
          const snippet = outputTail.replace(/\s+/g, " ").trim().slice(-240);
          reject(new Error(`${label} exited early (code ${code ?? "null"})${snippet ? `: ${snippet}` : ""}`));
          return;
        }
        onExit?.(code);
      });
    });
  }

  private async _startNgrok(
    localPort: number,
    ngrokOpts?: NgrokOptions,
    onProgress?: (note: string) => void,
    onUnexpectedExit?: (code: number | null) => void,
    gen = this.startGeneration,
  ): Promise<TunnelStartResult> {
    const exe = await ensureNgrokCli(this.dataDir, onProgress);
    if (gen !== this.startGeneration) {
      throw new Error("Tunnel start cancelled.");
    }
    const domain = (ngrokOpts?.domain ?? "")
      .replace(/^https?:\/\//i, "")
      .split("/")[0]
      .trim();
    const args = ["http", `http://127.0.0.1:${localPort}`, "--log=stdout", "--log-format=json"];
    if (domain) {
      args.push(`--domain=${domain}`);
    }
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    if (ngrokOpts?.authToken && ngrokOpts.authToken.trim()) {
      childEnv.NGROK_AUTHTOKEN = ngrokOpts.authToken.trim();
    }

    onProgress?.(domain ? `Connecting ngrok (${domain})...` : "Connecting ngrok tunnel...");
    const { publicUrl, child } = await this._spawnAndWaitForUrl(
      exe,
      args,
      "ngrok",
      "ngrok",
      20_000,
      false,
      onProgress,
      onUnexpectedExit,
      { env: childEnv, expectedDomain: domain },
    );
    if (gen !== this.startGeneration) {
      if (this.activeChild === child) this.activeChild = null;
      terminateChild(child);
      throw new Error("Tunnel start cancelled.");
    }
    try {
      await this._waitForHealthyTunnel(
        publicUrl,
        "ngrok",
        15_000,
        onProgress,
        () => gen === this.startGeneration && this.activeChild === child && child.exitCode === null,
      );
    } catch (err) {
      if (this.activeChild === child) this.activeChild = null;
      terminateChild(child);
      throw err;
    }
    if (gen !== this.startGeneration) {
      if (this.activeChild === child) this.activeChild = null;
      terminateChild(child);
      throw new Error("Tunnel start cancelled.");
    }
    this.activeProvider = "ngrok";
    return { publicUrl, activeProvider: "ngrok" };
  }

  private async _startCloudflare(
    localPort: number,
    onProgress?: (note: string) => void,
    onUnexpectedExit?: (code: number | null) => void,
    gen = this.startGeneration,
  ): Promise<TunnelStartResult> {
    const exe = await ensureCloudflaredCli(this.dataDir, onProgress);
    if (gen !== this.startGeneration) {
      throw new Error("Tunnel start cancelled.");
    }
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
    if (gen !== this.startGeneration) {
      if (this.activeChild === child) this.activeChild = null;
      terminateChild(child);
      throw new Error("Tunnel start cancelled.");
    }
    try {
      await this._waitForHealthyTunnel(
        publicUrl,
        "Cloudflare",
        18_000,
        onProgress,
        () => gen === this.startGeneration && this.activeChild === child && child.exitCode === null,
        2_500,
      );
    } catch (err) {
      if (this.activeChild === child) this.activeChild = null;
      terminateChild(child);
      throw err;
    }
    if (gen !== this.startGeneration) {
      if (this.activeChild === child) this.activeChild = null;
      terminateChild(child);
      throw new Error("Tunnel start cancelled.");
    }
    this.activeProvider = "cloudflare";
    return { publicUrl, activeProvider: "cloudflare" };
  }

  private async _startSshEndpoint(
    endpointLabel: string,
    args: string[],
    onProgress?: (note: string) => void,
    onUnexpectedExit?: (code: number | null) => void,
    gen = this.startGeneration,
  ): Promise<TunnelStartResult> {
    const sshExe = findSshCli();
    if (!sshExe) {
      throw new Error(
        process.platform === "win32"
          ? "Windows OpenSSH (ssh.exe) not found on this machine."
          : "OpenSSH client (ssh) not found on PATH. Install openssh-client.",
      );
    }
    if (gen !== this.startGeneration) {
      throw new Error("Tunnel start cancelled.");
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
    if (gen !== this.startGeneration) {
      if (this.activeChild === child) this.activeChild = null;
      terminateChild(child);
      throw new Error("Tunnel start cancelled.");
    }
    try {
      await this._waitForHealthyTunnel(
        publicUrl,
        endpointLabel,
        15_000,
        onProgress,
        () => gen === this.startGeneration && this.activeChild === child && child.exitCode === null,
      );
    } catch (err) {
      if (this.activeChild === child) this.activeChild = null;
      terminateChild(child);
      throw err;
    }
    if (gen !== this.startGeneration) {
      if (this.activeChild === child) this.activeChild = null;
      terminateChild(child);
      throw new Error("Tunnel start cancelled.");
    }
    this.activeProvider = "ssh";
    return { publicUrl, activeProvider: "ssh" };
  }

  private async _startSsh(
    localPort: number,
    onProgress?: (note: string) => void,
    onUnexpectedExit?: (code: number | null) => void,
    gen = this.startGeneration,
  ): Promise<TunnelStartResult> {
    const errors: string[] = [];

    const nullKnownHosts =
      process.platform === "win32" ? "UserKnownHostsFile=NUL" : "UserKnownHostsFile=/dev/null";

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
          nullKnownHosts,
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
        gen,
      );
    } catch (err) {
      if (gen !== this.startGeneration) throw err;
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
          nullKnownHosts,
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
        gen,
      );
    } catch (err) {
      if (gen !== this.startGeneration) throw err;
      errors.push(err instanceof Error ? err.message : String(err));
    }

    throw new Error(errors.join(" | "));
  }

  private async _startTailscale(
    localPort: number,
    onProgress?: (note: string) => void,
    gen = this.startGeneration,
  ): Promise<TunnelStartResult> {
    onProgress?.("Starting Tailscale Funnel...");
    const publicUrl = await this.tailscale.startFunnel(localPort);
    if (gen !== this.startGeneration) {
      await this.tailscale.stopFunnel().catch(() => undefined);
      throw new Error("Tunnel start cancelled.");
    }
    this.activeProvider = "tailscale";
    return { publicUrl, activeProvider: "tailscale" };
  }

  private async _stopActiveResources(): Promise<void> {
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

  public async start(
    localPort: number,
    provider: TunnelProvider,
    onProgress?: (note: string) => void,
    onUnexpectedExit?: (provider: ActiveTunnelProvider, code: number | null) => void,
    ngrokOpts?: NgrokOptions,
  ): Promise<TunnelStartResult> {
    const gen = ++this.startGeneration;
    await this._stopActiveResources();
    if (gen !== this.startGeneration) {
      throw new Error("Tunnel start cancelled.");
    }

    if (provider === "local") {
      this.activeProvider = "local";
      return { publicUrl: "", activeProvider: "local" };
    }
    if (provider === "tailscale") {
      return this._startTailscale(localPort, onProgress, gen);
    }
    if (provider === "ngrok") {
      return this._startNgrok(localPort, ngrokOpts, onProgress, (code) => onUnexpectedExit?.("ngrok", code), gen);
    }
    if (provider === "cloudflare") {
      return this._startCloudflare(localPort, onProgress, (code) => onUnexpectedExit?.("cloudflare", code), gen);
    }
    if (provider === "ssh") {
      return this._startSsh(localPort, onProgress, (code) => onUnexpectedExit?.("ssh", code), gen);
    }

    // auto: Tailscale (if signed in) -> ngrok (if authtoken configured) -> Cloudflare (if TCP 7844 reachable) -> SSH (pinggy:443 -> localhost.run)
    const errors: string[] = [];
    const tsActive = await this.tailscale.hasActiveLogin();
    if (gen !== this.startGeneration) {
      throw new Error("Tunnel start cancelled.");
    }
    if (tsActive) {
      try {
        return await this._startTailscale(localPort, onProgress, gen);
      } catch (err) {
        if (gen !== this.startGeneration) throw err;
        errors.push(`Tailscale: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const hasNgrokToken = Boolean(ngrokOpts?.authToken?.trim()) || hasLocalNgrokAuthToken();
    if (hasNgrokToken) {
      try {
        return await this._startNgrok(localPort, ngrokOpts, onProgress, (code) => onUnexpectedExit?.("ngrok", code), gen);
      } catch (err) {
        if (gen !== this.startGeneration) throw err;
        errors.push(`ngrok: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    onProgress?.("Checking Cloudflare edge reachability (TCP 7844)...");
    const cfEdgeOpen = await isCloudflareEdgeReachable();
    if (gen !== this.startGeneration) {
      throw new Error("Tunnel start cancelled.");
    }
    if (cfEdgeOpen) {
      try {
        return await this._startCloudflare(localPort, onProgress, (code) => onUnexpectedExit?.("cloudflare", code), gen);
      } catch (err) {
        if (gen !== this.startGeneration) throw err;
        errors.push(`Cloudflare: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      errors.push("Cloudflare: TCP 7844 blocked on this network, switching to SSH (443)");
    }

    try {
      return await this._startSsh(localPort, onProgress, (code) => onUnexpectedExit?.("ssh", code), gen);
    } catch (err) {
      if (gen !== this.startGeneration) throw err;
      errors.push(`SSH: ${err instanceof Error ? err.message : String(err)}`);
    }

    throw new Error(
      `No public tunnel could start (${errors.join(" | ")}). Local server is still running at http://127.0.0.1:${localPort}/mcp`,
    );
  }

  public async stop(): Promise<void> {
    this.startGeneration += 1;
    await this._stopActiveResources();
  }
}
