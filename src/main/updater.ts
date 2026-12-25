import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { InstallMode, UpdateChannel, UpdateState } from "../shared/types";

const GITHUB_REPO = "kanaya23/pi-mcp";
const RELEASES_ATOM = `https://github.com/${GITHUB_REPO}/releases.atom`;
const RELEASES_API = `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=20`;
const DEFAULT_RELEASE_ASSETS = [
  "Pi-MCP.exe",
  "Pi-MCP-Linux-x86_64.AppImage",
  "Pi-MCP-Linux-amd64.deb",
];

function decodeXmlTag(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function buildStandardReleaseAssets(tag: string): GithubAsset[] {
  const encodedTag = encodeURIComponent(tag);
  return DEFAULT_RELEASE_ASSETS.map((name) => ({
    name,
    browser_download_url: `https://github.com/${GITHUB_REPO}/releases/download/${encodedTag}/${name}`,
    size: 0,
  }));
}

export function parseReleasesAtom(xml: string): GithubRelease[] {
  const entries = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? [];
  const out: GithubRelease[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    let tag = "";
    let htmlUrl = "";
    const linkMatch = entry.match(/<link[^>]+href=["']([^"']*\/releases\/tag\/([^"'?#]+))["']/i);
    if (linkMatch) {
      htmlUrl = decodeXmlTag(linkMatch[1]);
      tag = decodeURIComponent(decodeXmlTag(linkMatch[2])).trim();
    } else {
      const idMatch = entry.match(/<id>[^<]*\/([^\/<\s]+)<\/id>/i);
      if (idMatch) {
        tag = decodeXmlTag(idMatch[1]).trim();
        htmlUrl = `https://github.com/${GITHUB_REPO}/releases/tag/${encodeURIComponent(tag)}`;
      }
    }
    if (!tag || seen.has(tag) || !parseSemver(tag)) continue;
    seen.add(tag);
    const titleMatch = entry.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    out.push({
      tag_name: tag,
      name: titleMatch ? decodeXmlTag(titleMatch[1]).trim() : tag,
      html_url: htmlUrl,
      prerelease: isPrereleaseTag(tag),
      draft: false,
      assets: buildStandardReleaseAssets(tag),
    });
  }
  return out;
}

export interface GithubAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

export interface GithubRelease {
  tag_name: string;
  name?: string;
  html_url: string;
  prerelease?: boolean;
  draft?: boolean;
  assets?: GithubAsset[];
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  pre: string;
}

export function parseSemver(raw: string): ParsedSemver | null {
  const clean = raw.trim().replace(/^v/i, "");
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] || "",
  };
}

export function isPrereleaseTag(raw: string): boolean {
  const parsed = parseSemver(raw);
  if (parsed && parsed.pre) return true;
  return /-experimental|-alpha|-beta|-rc/i.test(raw);
}

export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, undefined, { numeric: true });
}

export function detectInstallMode(
  isPackaged: boolean,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): InstallMode {
  if (platform === "win32") {
    if (env.PORTABLE_EXECUTABLE_FILE) return "portable-win";
    if (isPackaged && /pi-mcp.*\.exe$/i.test(path.basename(execPath))) return "portable-win";
    return "dev-local";
  }
  if (platform === "linux") {
    if (env.APPIMAGE) return "appimage-linux";
    if (isPackaged && execPath.startsWith("/opt/")) return "deb-linux";
    return "dev-local";
  }
  return "dev-local";
}

export function selectReleaseAsset(
  assets: GithubAsset[],
  platform: NodeJS.Platform,
  isAppImage: boolean,
): GithubAsset | null {
  if (platform === "win32") {
    return (
      assets.find((a) => /^pi-mcp\.exe$/i.test(a.name)) ??
      assets.find((a) => /\.exe$/i.test(a.name)) ??
      null
    );
  }
  if (platform === "linux") {
    if (isAppImage) {
      return assets.find((a) => /\.appimage$/i.test(a.name)) ?? null;
    }
    return (
      assets.find((a) => /\.deb$/i.test(a.name)) ??
      assets.find((a) => /\.appimage$/i.test(a.name)) ??
      null
    );
  }
  return null;
}

export function makeInitialUpdateState(
  currentVersion: string,
  channel: UpdateChannel = "experimental",
  installMode: InstallMode = "dev-local",
): UpdateState {
  return {
    status: "idle",
    channel,
    currentVersion: currentVersion.replace(/^v/i, ""),
    latestVersion: "",
    latestTag: "",
    releaseUrl: "",
    assetName: "",
    assetUrl: "",
    installMode,
    isChannelSwitch: false,
    isDowngrade: false,
    progress: 0,
    downloadedPath: "",
    message: "",
    error: "",
    checkedAt: 0,
  };
}

export function evaluateReleasesForChannel(
  currentVersion: string,
  channel: UpdateChannel,
  releases: GithubRelease[],
  platform: NodeJS.Platform = process.platform,
  isAppImage = Boolean(process.env.APPIMAGE),
  installMode: InstallMode = "dev-local",
): UpdateState {
  const base = makeInitialUpdateState(currentVersion, channel, installMode);
  const candidates = releases.filter((r) => {
    if (r.draft) return false;
    if (channel === "stable") {
      if (r.prerelease) return false;
      if (isPrereleaseTag(r.tag_name)) return false;
    }
    return Boolean(parseSemver(r.tag_name));
  });

  if (candidates.length === 0) {
    return {
      ...base,
      status: "up-to-date",
      message: `No ${channel} releases published yet.`,
      checkedAt: Date.now(),
    };
  }

  candidates.sort((x, y) => compareVersions(y.tag_name, x.tag_name));
  const latest = candidates[0];
  const latestVer = latest.tag_name.replace(/^v/i, "");
  const asset = selectReleaseAsset(latest.assets ?? [], platform, isAppImage);
  const currentChannel: UpdateChannel = isPrereleaseTag(base.currentVersion)
    ? "experimental"
    : "stable";
  const cmp = compareVersions(latestVer, base.currentVersion);
  const isChannelSwitch = channel !== currentChannel && latestVer !== base.currentVersion;
  const isDowngrade = cmp < 0;
  const hasUpdate = cmp > 0 || isChannelSwitch;

  const channelLabel = channel === "stable" ? "Stable" : "Experimental";
  const message = hasUpdate
    ? isChannelSwitch
      ? `Switch to ${channelLabel} v${latestVer}`
      : `Update available: v${latestVer}`
    : `Up to date on ${channelLabel} (v${base.currentVersion})`;

  return {
    ...base,
    status: hasUpdate ? "available" : "up-to-date",
    latestVersion: latestVer,
    latestTag: latest.tag_name,
    releaseUrl: latest.html_url,
    assetName: asset?.name ?? "",
    assetUrl: asset?.browser_download_url ?? "",
    isChannelSwitch,
    isDowngrade,
    message,
    checkedAt: Date.now(),
  };
}

export async function checkUpstreamUpdate(
  currentVersion: string,
  channel: UpdateChannel,
  installMode: InstallMode = "dev-local",
): Promise<UpdateState> {
  const base = makeInitialUpdateState(currentVersion, channel, installMode);
  const headers = { "User-Agent": `Pi-MCP-Mediator/${base.currentVersion}` };

  // Primary: releases.atom on github.com (no 60 req/hr api.github.com rate limit)
  try {
    const atomRes = await fetch(RELEASES_ATOM, {
      headers: { ...headers, Accept: "application/atom+xml, application/xml, text/xml" },
      signal: AbortSignal.timeout(12_000),
    });
    if (atomRes.ok) {
      const xml = await atomRes.text();
      const parsed = parseReleasesAtom(xml);
      if (parsed.length > 0) {
        return evaluateReleasesForChannel(
          currentVersion,
          channel,
          parsed,
          process.platform,
          Boolean(process.env.APPIMAGE),
          installMode,
        );
      }
    }
  } catch {
    // Fall back to REST API below
  }

  // Fallback: api.github.com REST API
  try {
    const res = await fetch(RELEASES_API, {
      headers: {
        ...headers,
        Accept: "application/vnd.github+json",
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      const remaining = res.headers.get("x-ratelimit-remaining");
      const resetEpoch = Number(res.headers.get("x-ratelimit-reset") || "0");
      let errorMsg = `GitHub returned HTTP ${res.status}.`;
      if ((res.status === 403 || res.status === 429) && remaining === "0" && resetEpoch > 0) {
        const resetTime = new Date(resetEpoch * 1000).toTimeString().slice(0, 5);
        errorMsg = `GitHub API rate limit reached (resets at ${resetTime}).`;
      }
      return {
        ...base,
        status: "error",
        error: errorMsg,
        checkedAt: Date.now(),
      };
    }
    const releases = (await res.json()) as GithubRelease[];
    return evaluateReleasesForChannel(
      currentVersion,
      channel,
      releases,
      process.platform,
      Boolean(process.env.APPIMAGE),
      installMode,
    );
  } catch (err) {
    return {
      ...base,
      status: "error",
      error: err instanceof Error ? err.message : String(err),
      checkedAt: Date.now(),
    };
  }
}

export function buildWindowsSwapScript(opts: {
  pidToWait: number;
  srcPath: string;
  dstPath: string;
  logPath: string;
  expectedSize: number;
}): string {
  const esc = (s: string) => s.replace(/'/g, "''");
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$pidToWait = ${opts.pidToWait}`,
    `$src = '${esc(opts.srcPath)}'`,
    `$dst = '${esc(opts.dstPath)}'`,
    `$log = '${esc(opts.logPath)}'`,
    `$expectedSize = ${opts.expectedSize}`,
    `function Log($m) { Add-Content -LiteralPath $log -Value ("[" + (Get-Date -Format 's') + "] " + $m) -ErrorAction SilentlyContinue }`,
    `Log "Updater started (waiting for PID $pidToWait -> $dst, expected $expectedSize bytes)"`,
    `for ($i = 0; $i -lt 80; $i++) {`,
    `  if (-not (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)) { break }`,
    `  Start-Sleep -Milliseconds 250`,
    `}`,
    `Start-Sleep -Milliseconds 800`,
    `$swapped = $false`,
    `for ($attempt = 1; $attempt -le 40; $attempt++) {`,
    `  try {`,
    `    if (-not (Test-Path -LiteralPath $src)) { Log "Source missing: $src"; break }`,
    `    Copy-Item -LiteralPath $src -Destination $dst -Force`,
    `    $actualSize = (Get-Item -LiteralPath $dst).Length`,
    `    if ($actualSize -ne $expectedSize) { throw "Size mismatch after copy ($actualSize != $expectedSize)" }`,
    `    Remove-Item -LiteralPath $src -Force -ErrorAction SilentlyContinue`,
    `    $swapped = $true`,
    `    Log "Swap succeeded on attempt $attempt ($actualSize bytes)"`,
    `    break`,
    `  } catch {`,
    `    Log "Attempt $attempt failed: $($_.Exception.Message)"`,
    `    Start-Sleep -Milliseconds 350`,
    `  }`,
    `}`,
    `if ($swapped) {`,
    `  Log "Relaunching $dst"`,
    `  Start-Process -FilePath $dst -WorkingDirectory (Split-Path -Parent $dst)`,
    `} else {`,
    `  Log "Swap failed; launching downloaded binary $src"`,
    `  if (Test-Path -LiteralPath $src) { Start-Process -FilePath $src }`,
    `}`,
  ].join("\r\n");
}

function launchWindowsDetachedOutsideJob(scriptPath: string, logPath: string): "shell" | "wmi" | "spawn" {
  const esc = (s: string) => s.replace(/'/g, "''");
  const psArgs = `-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath.replace(/"/g, '""')}"`;
  const launcher = [
    `$script = '${esc(scriptPath)}'`,
    `$log = '${esc(logPath)}'`,
    `$argsStr = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $script + '"'`,
    `try {`,
    `  $sw = [System.Activator]::CreateInstance([System.Type]::GetTypeFromCLSID([System.Guid]::Parse('9BA05972-F6A8-11CF-A442-00A0C90A8F39')))`,
    `  $exp = $sw.Item().Document.Application`,
    `  $exp.ShellExecute('powershell.exe', $argsStr, (Split-Path -Parent $script), 'open', 0)`,
    `  Write-Output 'LAUNCH_METHOD=shell'`,
    `  exit 0`,
    `} catch {`,
    `  Add-Content -LiteralPath $log -Value ("ShellWindows launch failed: " + $_.Exception.Message) -ErrorAction SilentlyContinue`,
    `}`,
    `try {`,
    `  $cmd = 'powershell.exe ' + $argsStr`,
    `  $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }`,
    `  if ($res.ReturnValue -eq 0) {`,
    `    Write-Output 'LAUNCH_METHOD=wmi'`,
    `    exit 0`,
    `  }`,
    `  Add-Content -LiteralPath $log -Value ("WMI launch return code: " + $res.ReturnValue) -ErrorAction SilentlyContinue`,
    `} catch {`,
    `  Add-Content -LiteralPath $log -Value ("WMI launch failed: " + $_.Exception.Message) -ErrorAction SilentlyContinue`,
    `}`,
    `exit 2`,
  ].join("\r\n");

  const encoded = Buffer.from(launcher, "utf16le").toString("base64");
  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { encoding: "utf-8", timeout: 10_000, windowsHide: true },
  );
  if (res.status === 0 && typeof res.stdout === "string") {
    if (res.stdout.includes("LAUNCH_METHOD=shell")) return "shell";
    if (res.stdout.includes("LAUNCH_METHOD=wmi")) return "wmi";
  }

  // Last-resort direct spawn
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", scriptPath],
    { detached: true, stdio: "ignore", windowsHide: true },
  );
  void psArgs;
  child.unref();
  return "spawn";
}

export async function downloadAndApplyUpdate(
  state: UpdateState,
  onQuit: () => Promise<void>,
  onProgress?: (pct: number) => void,
): Promise<{ started: boolean; downloadedPath: string; message: string }> {
  if (!state.assetUrl || !state.assetName) {
    throw new Error("No compatible release binary found for this platform.");
  }

  const res = await fetch(state.assetUrl, {
    headers: { "User-Agent": `Pi-MCP-Mediator/${state.currentVersion}` },
    signal: AbortSignal.timeout(240_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to download ${state.assetName} (HTTP ${res.status}).`);
  }

  const tmpDir = path.join(os.tmpdir(), "pi-mcp-update");
  fs.mkdirSync(tmpDir, { recursive: true });
  const downloadedPath = path.join(tmpDir, state.assetName);
  const partPath = `${downloadedPath}.part`;

  const totalBytes = Number(res.headers.get("content-length") || "0");
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const outStream = fs.createWriteStream(partPath);
    let received = 0;
    let lastPct = -1;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          outStream.write(Buffer.from(value));
          received += value.byteLength;
          if (totalBytes > 0 && onProgress) {
            const pct = Math.min(99, Math.round((received / totalBytes) * 100));
            if (pct >= lastPct + 4 || pct === 99) {
              lastPct = pct;
              onProgress(pct);
            }
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        outStream.on("error", reject);
        outStream.end(() => resolve());
      });
    } catch (err) {
      outStream.destroy();
      try {
        fs.unlinkSync(partPath);
      } catch {
        // ignore
      }
      throw err;
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(partPath, buf);
  }
  fs.renameSync(partPath, downloadedPath);
  onProgress?.(100);

  if (process.platform === "win32") {
    const targetExe =
      process.env.PORTABLE_EXECUTABLE_FILE ||
      (state.installMode === "portable-win" && /pi-mcp.*\.exe$/i.test(path.basename(process.execPath))
        ? process.execPath
        : "");
    if (!targetExe) {
      return {
        started: false,
        downloadedPath,
        message: `Downloaded v${state.latestVersion} locally (dev build). Open folder to launch it.`,
      };
    }
    const scriptPath = path.join(tmpDir, "apply-update.ps1");
    const logPath = path.join(tmpDir, "update.log");
    const expectedSize = fs.statSync(downloadedPath).size;
    try {
      if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
    } catch {
      // ignore
    }
    const ps = buildWindowsSwapScript({
      pidToWait: process.pid,
      srcPath: downloadedPath,
      dstPath: targetExe,
      logPath,
      expectedSize,
    });
    fs.writeFileSync(scriptPath, `\ufeff${ps}`, "utf-8");
    const method = launchWindowsDetachedOutsideJob(scriptPath, logPath);
    setTimeout(() => void onQuit(), method === "spawn" ? 250 : 350);
    return { started: true, downloadedPath, message: "Swapping Pi-MCP.exe and relaunching..." };
  }

  if (process.platform === "linux") {
    const appImagePath = process.env.APPIMAGE || "";
    if (appImagePath && /\.appimage$/i.test(state.assetName)) {
      const staged = `${appImagePath}.new`;
      fs.copyFileSync(downloadedPath, staged);
      fs.chmodSync(staged, 0o755);
      fs.renameSync(staged, appImagePath);
      const child = spawn(appImagePath, ["--no-sandbox"], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      setTimeout(() => void onQuit(), 200);
      return { started: true, downloadedPath, message: "Replaced AppImage and relaunching..." };
    }
    if (/\.deb$/i.test(state.assetName) && state.installMode === "deb-linux") {
      const safeDeb = downloadedPath.replace(/"/g, '\\"');
      const child = spawn(
        "/bin/bash",
        [
          "-c",
          `sleep 0.6; pkexec dpkg -i "${safeDeb}" && setsid /opt/Pi-MCP/pi-mcp-mediator --no-sandbox >/dev/null 2>&1 < /dev/null &`,
        ],
        { detached: true, stdio: "ignore", env: process.env },
      );
      child.unref();
      setTimeout(() => void onQuit(), 250);
      return { started: true, downloadedPath, message: "Installing .deb via pkexec and relaunching..." };
    }
  }

  return {
    started: false,
    downloadedPath,
    message: `Downloaded ${state.assetName} locally. Open folder to install.`,
  };
}
