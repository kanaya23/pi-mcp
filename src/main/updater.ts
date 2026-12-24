import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { UpdateChannel, UpdateState } from "../shared/types";

const GITHUB_REPO = "kanaya23/pi-mcp";
const RELEASES_API = `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=15`;

interface GithubAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

interface GithubRelease {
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

export function selectReleaseAsset(assets: GithubAsset[], platform: NodeJS.Platform, isAppImage: boolean): GithubAsset | null {
  if (platform === "win32") {
    return assets.find((a) => /^pi-mcp\.exe$/i.test(a.name)) ?? assets.find((a) => /\.exe$/i.test(a.name)) ?? null;
  }
  if (platform === "linux") {
    if (isAppImage) {
      return assets.find((a) => /\.appimage$/i.test(a.name)) ?? null;
    }
    return assets.find((a) => /\.deb$/i.test(a.name)) ?? assets.find((a) => /\.appimage$/i.test(a.name)) ?? null;
  }
  return null;
}

export function makeInitialUpdateState(currentVersion: string): UpdateState {
  return {
    status: "idle",
    currentVersion: currentVersion.replace(/^v/i, ""),
    latestVersion: "",
    latestTag: "",
    releaseUrl: "",
    assetName: "",
    assetUrl: "",
    error: "",
    checkedAt: 0,
  };
}

export async function checkUpstreamUpdate(
  currentVersion: string,
  channel: UpdateChannel,
): Promise<UpdateState> {
  const base = makeInitialUpdateState(currentVersion);
  try {
    const res = await fetch(RELEASES_API, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `Pi-MCP-Mediator/${base.currentVersion}`,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      return {
        ...base,
        status: "error",
        error: `GitHub API returned HTTP ${res.status}.`,
        checkedAt: Date.now(),
      };
    }
    const releases = (await res.json()) as GithubRelease[];
    const candidates = releases.filter((r) => {
      if (r.draft) return false;
      if (channel === "stable") {
        if (r.prerelease) return false;
        if (/-experimental|-alpha|-beta|-rc/i.test(r.tag_name)) return false;
      }
      return Boolean(parseSemver(r.tag_name));
    });

    if (candidates.length === 0) {
      return { ...base, status: "up-to-date", checkedAt: Date.now() };
    }

    candidates.sort((x, y) => compareVersions(y.tag_name, x.tag_name));
    const latest = candidates[0];
    const latestVer = latest.tag_name.replace(/^v/i, "");
    const asset = selectReleaseAsset(
      latest.assets ?? [],
      process.platform,
      Boolean(process.env.APPIMAGE),
    );
    const hasUpdate = compareVersions(latestVer, base.currentVersion) > 0;
    return {
      ...base,
      status: hasUpdate ? "available" : "up-to-date",
      latestVersion: latestVer,
      latestTag: latest.tag_name,
      releaseUrl: latest.html_url,
      assetName: asset?.name ?? "",
      assetUrl: asset?.browser_download_url ?? "",
      checkedAt: Date.now(),
    };
  } catch (err) {
    return {
      ...base,
      status: "error",
      error: err instanceof Error ? err.message : String(err),
      checkedAt: Date.now(),
    };
  }
}

export async function downloadAndApplyUpdate(
  state: UpdateState,
  onQuit: () => Promise<void>,
): Promise<{ started: boolean; message: string }> {
  if (!state.assetUrl || !state.assetName) {
    throw new Error("No compatible release binary found for this platform.");
  }

  const res = await fetch(state.assetUrl, {
    headers: { "User-Agent": `Pi-MCP-Mediator/${state.currentVersion}` },
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to download ${state.assetName} (HTTP ${res.status}).`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const tmpDir = path.join(os.tmpdir(), "pi-mcp-update");
  fs.mkdirSync(tmpDir, { recursive: true });
  const downloadedPath = path.join(tmpDir, state.assetName);
  fs.writeFileSync(downloadedPath, buf);

  if (process.platform === "win32") {
    const targetExe = process.env.PORTABLE_EXECUTABLE_FILE || "";
    if (!targetExe) {
      return {
        started: false,
        message: `Downloaded to ${downloadedPath}. Run it manually (dev build detected).`,
      };
    }
    const scriptPath = path.join(tmpDir, "apply-update.ps1");
    const esc = (s: string) => s.replace(/'/g, "''");
    const ps = [
      `Start-Sleep -Milliseconds 1200`,
      `try {`,
      `  Move-Item -LiteralPath '${esc(downloadedPath)}' -Destination '${esc(targetExe)}' -Force`,
      `  Start-Process -FilePath '${esc(targetExe)}'`,
      `} catch {`,
      `  Start-Process -FilePath '${esc(downloadedPath)}'`,
      `}`,
    ].join("\r\n");
    fs.writeFileSync(scriptPath, `\ufeff${ps}`, "utf-8");
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", scriptPath],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.unref();
    setTimeout(() => void onQuit(), 200);
    return { started: true, message: "Swapping Pi-MCP.exe and relaunching..." };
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
      return { started: true, message: "Replaced AppImage and relaunching..." };
    }
    if (/\.deb$/i.test(state.assetName)) {
      const child = spawn(
        "/bin/bash",
        [
          "-c",
          `sleep 0.5; pkexec dpkg -i "${downloadedPath}" && nohup /opt/Pi-MCP/pi-mcp-mediator --no-sandbox >/dev/null 2>&1 &`,
        ],
        { detached: true, stdio: "ignore" },
      );
      child.unref();
      setTimeout(() => void onQuit(), 250);
      return { started: true, message: "Installing .deb via pkexec and relaunching..." };
    }
  }

  return {
    started: false,
    message: `Downloaded update to ${downloadedPath}.`,
  };
}
