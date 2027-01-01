import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { InstallMode, UpdateChannel, UpdateState } from "../shared/types";

export function parseSha256Sums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+[* ]?(.+)$/);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const rawFile = match[2].trim();
    const baseName = path.posix.basename(rawFile.replace(/\\/g, "/")).toLowerCase();
    if (baseName) {
      out.set(baseName, digest);
    }
  }
  return out;
}

export function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function fetchReleaseSha256Sums(
  tag: string,
  currentVersion: string,
): Promise<Map<string, string> | null> {
  if (!tag) return null;
  const url = `https://github.com/${GITHUB_REPO}/releases/download/${encodeURIComponent(tag)}/SHA256SUMS.txt`;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": `Pi-MCP-Mediator/${currentVersion}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const text = await res.text();
    const map = parseSha256Sums(text);
    return map.size > 0 ? map : null;
  } catch {
    return null;
  }
}

function getLocalBinaryPath(installMode: InstallMode): string {
  if (process.platform === "win32" && installMode === "portable-win") {
    return (
      process.env.PORTABLE_EXECUTABLE_FILE ||
      (/pi-mcp.*\.exe$/i.test(path.basename(process.execPath)) ? process.execPath : "")
    );
  }
  if (process.platform === "linux" && installMode === "appimage-linux") {
    return process.env.APPIMAGE || "";
  }
  return "";
}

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
        const evaluated = evaluateReleasesForChannel(
          currentVersion,
          channel,
          parsed,
          process.platform,
          Boolean(process.env.APPIMAGE),
          installMode,
        );
        if (evaluated.status === "available" && evaluated.assetUrl) {
          let assetMissing = false;
          try {
            const headRes = await fetch(evaluated.assetUrl, {
              method: "HEAD",
              headers,
              signal: AbortSignal.timeout(8_000),
            });
            if (headRes.status === 404) {
              assetMissing = true;
            }
          } catch {
            // Transient HEAD error: keep atom evaluation result
          }
          if (!assetMissing) {
            return evaluated;
          }
          // Fall through to REST API below when the asset returns 404 (mid-CI build)
        } else if (
          evaluated.status === "up-to-date" &&
          evaluated.latestTag &&
          evaluated.assetName &&
          (installMode === "portable-win" || installMode === "appimage-linux")
        ) {
          const localBin = getLocalBinaryPath(installMode);
          if (localBin && fs.existsSync(localBin)) {
            try {
              const sums = await fetchReleaseSha256Sums(evaluated.latestTag, base.currentVersion);
              const expectedHash = sums?.get(evaluated.assetName.toLowerCase());
              if (expectedHash) {
                const actualHash = await computeFileSha256(localBin);
                if (actualHash !== expectedHash) {
                  return {
                    ...evaluated,
                    status: "available",
                    message: `Updated build available for v${evaluated.latestVersion}`,
                  };
                }
              }
            } catch {
              // Ignore checksum check failure during up-to-date probe
            }
          }
          return evaluated;
        } else {
          return evaluated;
        }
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
    const evaluated = evaluateReleasesForChannel(
      currentVersion,
      channel,
      releases,
      process.platform,
      Boolean(process.env.APPIMAGE),
      installMode,
    );
    if (evaluated.status === "available" && !evaluated.assetUrl && evaluated.latestTag) {
      return {
        ...evaluated,
        status: "up-to-date",
        message: "Release build still in progress...",
      };
    }
    return evaluated;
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
  expectedSha256?: string;
}): string {
  const esc = (s: string) => s.replace(/'/g, "''");
  const expectedSha256 = (opts.expectedSha256 || "").trim().toLowerCase();
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$pidToWait = ${opts.pidToWait}`,
    `$src = '${esc(opts.srcPath)}'`,
    `$dst = '${esc(opts.dstPath)}'`,
    `$bak = "$dst.bak"`,
    `$new = "$dst.new"`,
    `$log = '${esc(opts.logPath)}'`,
    `$expectedSize = ${opts.expectedSize}`,
    `$expectedSha256 = '${esc(expectedSha256)}'`,
    `function Log($m) { Add-Content -LiteralPath $log -Value ("[" + (Get-Date -Format 's') + "] " + $m) -ErrorAction SilentlyContinue }`,
    `function Wait-FileUnlocked($p, $maxTries) {`,
    `  for ($t = 0; $t -lt $maxTries; $t++) {`,
    `    if (-not (Test-Path -LiteralPath $p)) { return $true }`,
    `    try {`,
    `      $fs = [System.IO.File]::Open($p, 'Open', 'ReadWrite', 'None')`,
    `      $fs.Close()`,
    `      return $true`,
    `    } catch {`,
    `      Start-Sleep -Milliseconds 250`,
    `    }`,
    `  }`,
    `  return $false`,
    `}`,
    `Log "Updater started (waiting for PID $pidToWait -> $dst, expected $expectedSize bytes)"`,
    `for ($i = 0; $i -lt 80; $i++) {`,
    `  if (-not (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)) { break }`,
    `  Start-Sleep -Milliseconds 250`,
    `}`,
    `Start-Sleep -Milliseconds 600`,
    `if (-not (Wait-FileUnlocked $dst 40)) {`,
    `  Log "Warning: target file still locked after wait window: $dst"`,
    `}`,
    `$swapped = $false`,
    `for ($attempt = 1; $attempt -le 40; $attempt++) {`,
    `  try {`,
    `    if (-not (Test-Path -LiteralPath $src)) { Log "Source missing: $src"; break }`,
    `    if (Test-Path -LiteralPath $dst) {`,
    `      Copy-Item -LiteralPath $src -Destination $new -Force`,
    `      $stagedSize = (Get-Item -LiteralPath $new).Length`,
    `      if ($stagedSize -ne $expectedSize) { throw "Size mismatch after staging ($stagedSize != $expectedSize)" }`,
    `      if ($expectedSha256 -ne '') {`,
    `        $stagedHash = (Get-FileHash -LiteralPath $new -Algorithm SHA256).Hash.ToLowerInvariant()`,
    `        if ($stagedHash -ne $expectedSha256) { throw "SHA-256 mismatch after staging ($stagedHash != $expectedSha256)" }`,
    `      }`,
    `      [System.IO.File]::Replace($new, $dst, $bak)`,
    `    } else {`,
    `      Copy-Item -LiteralPath $src -Destination $dst -Force`,
    `    }`,
    `    $actualSize = (Get-Item -LiteralPath $dst).Length`,
    `    if ($actualSize -ne $expectedSize) { throw "Size mismatch after copy ($actualSize != $expectedSize)" }`,
    `    if ($expectedSha256 -ne '') {`,
    `      $actualHash = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash.ToLowerInvariant()`,
    `      if ($actualHash -ne $expectedSha256) { throw "SHA-256 mismatch after swap ($actualHash != $expectedSha256)" }`,
    `    }`,
    `    Remove-Item -LiteralPath $src -Force -ErrorAction SilentlyContinue`,
    `    $swapped = $true`,
    `    Log "Swap succeeded on attempt $attempt ($actualSize bytes)"`,
    `    break`,
    `  } catch {`,
    `    Remove-Item -LiteralPath $new -Force -ErrorAction SilentlyContinue`,
    `    Log "Attempt $attempt failed: $($_.Exception.Message)"`,
    `    Start-Sleep -Milliseconds 350`,
    `  }`,
    `}`,
    `if ($swapped) {`,
    `  Log "Relaunching $dst"`,
    `  $proc = Start-Process -FilePath $dst -WorkingDirectory (Split-Path -Parent $dst) -PassThru`,
    `  Start-Sleep -Milliseconds 2500`,
    `  if ($proc -and $proc.HasExited -and $proc.ExitCode -ne 0 -and (Test-Path -LiteralPath $bak)) {`,
    `    Log "New binary exited immediately with code $($proc.ExitCode); rolling back from $bak"`,
    `    try {`,
    `      Wait-FileUnlocked $dst 20 | Out-Null`,
    `      Copy-Item -LiteralPath $bak -Destination $dst -Force`,
    `      Start-Process -FilePath $dst -WorkingDirectory (Split-Path -Parent $dst)`,
    `    } catch {`,
    `      Log "Rollback failed: $($_.Exception.Message)"`,
    `    }`,
    `  }`,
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
    let streamError: Error | null = null;
    outStream.on("error", (err) => {
      streamError = err instanceof Error ? err : new Error(String(err));
    });
    let received = 0;
    let lastPct = -1;
    try {
      while (true) {
        if (streamError) throw streamError;
        const { done, value } = await reader.read();
        if (streamError) throw streamError;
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
        if (streamError) {
          reject(streamError);
          return;
        }
        outStream.once("error", reject);
        outStream.end(() => {
          if (streamError) {
            reject(streamError);
          } else {
            resolve();
          }
        });
      });
      if (totalBytes > 0 && received !== totalBytes) {
        throw new Error(`Incomplete download for ${state.assetName} (${received} != ${totalBytes} bytes).`);
      }
    } catch (err) {
      await reader.cancel().catch(() => undefined);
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
    if (totalBytes > 0 && buf.byteLength !== totalBytes) {
      throw new Error(`Incomplete download for ${state.assetName} (${buf.byteLength} != ${totalBytes} bytes).`);
    }
    fs.writeFileSync(partPath, buf);
  }
  fs.renameSync(partPath, downloadedPath);

  let expectedSha256 = "";
  const sums = await fetchReleaseSha256Sums(state.latestTag, state.currentVersion);
  const manifestDigest = sums?.get(state.assetName.toLowerCase());
  if (manifestDigest) {
    const actualDigest = await computeFileSha256(downloadedPath);
    if (actualDigest !== manifestDigest) {
      try {
        fs.unlinkSync(downloadedPath);
      } catch {
        // ignore
      }
      throw new Error(
        `SHA-256 verification failed for ${state.assetName} (expected ${manifestDigest}, got ${actualDigest}).`,
      );
    }
    expectedSha256 = manifestDigest;
  }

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
      expectedSha256,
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
      const backup = `${appImagePath}.bak`;
      fs.copyFileSync(appImagePath, backup);
      fs.copyFileSync(downloadedPath, staged);
      fs.chmodSync(staged, 0o755);
      fs.renameSync(staged, appImagePath);
      const child = spawn(
        "/bin/sh",
        [
          "-c",
          'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; exec "$2" --no-sandbox',
          "_",
          String(process.pid),
          appImagePath,
        ],
        {
          detached: true,
          stdio: "ignore",
        },
      );
      child.unref();
      setTimeout(() => void onQuit(), 100);
      return { started: true, downloadedPath, message: "Replaced AppImage and relaunching..." };
    }
    if (/\.deb$/i.test(state.assetName) && state.installMode === "deb-linux") {
      const child = spawn(
        "/bin/bash",
        [
          "-c",
          'while kill -0 "$2" 2>/dev/null; do sleep 0.2; done; pkexec dpkg -i "$1" && setsid /opt/Pi-MCP/pi-mcp-mediator --no-sandbox >/dev/null 2>&1 < /dev/null &',
          "_",
          downloadedPath,
          String(process.pid),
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
