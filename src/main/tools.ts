import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Config } from "./config";
import { FlightRecorder } from "./flight_recorder";
import { SkillRegistry } from "./skills";
import type { RunningTaskSummary } from "../shared/types";

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

const VIDEO_MIME_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".m4v": "video/x-m4v",
};

const MAX_VIDEO_READ_BYTES = 500 * 1024 * 1024;

function formatMediaSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

const DEFAULT_SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".venv",
  "venv",
  "dist",
  "build",
  "out",
  ".next",
]);

const MAX_TEXT_READ_BYTES = 2 * 1024 * 1024;
const MAX_GREP_FILE_BYTES = 1 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8192;

export interface MediaFileRef {
  filePath: string;
  mimeType: string;
  size: number;
}

export interface ToolResult {
  isError?: boolean;
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  /** Internal only: stripped by PiMCPServer before returning JSON-RPC. */
  _mediaFiles?: MediaFileRef[];
}

export interface ToolContext {
  workspaceEpoch: number;
  agentId?: string;
  agentName?: string;
  cwd?: string;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, BINARY_SNIFF_BYTES);
  if (sample.includes(0)) return true;
  let nonText = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const b = sample[i];
    if (b < 9 || (b > 13 && b < 32)) {
      nonText += 1;
    }
  }
  return sample.length > 0 && nonText / sample.length > 0.3;
}

function globToRegex(glob: string, caseInsensitive: boolean): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\.^$+{}()|[]".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out, caseInsensitive ? "i" : "");
}

function atomicWriteText(targetPath: string, content: string): void {
  const parentDir = path.dirname(targetPath);
  if (parentDir && !fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }
  const nonce = crypto.randomBytes(4).toString("hex");
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${nonce}.tmp`;
  try {
    fs.writeFileSync(tmp, content, "utf-8");
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function findWindowsBash(): string | null {
  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Git", "bin", "bash.exe"),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function findExecutableOnPath(name: string, envPath?: string): string | null {
  const pathEnv = envPath ?? process.env.PATH ?? process.env.Path ?? "";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, `${name}${ext}`);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function diagnoseEditMismatch(fileContent: string, oldText: string): string {
  const fileLines = fileContent.split(/\r?\n/);
  const wantLines = oldText.split(/\r?\n/);
  const firstNonEmptyIdx = wantLines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmptyIdx < 0) return "";

  const anchorNeedle = wantLines[firstNonEmptyIdx];
  const anchorTrimmed = anchorNeedle.trim();

  let bestAnchor = -1;
  for (let i = 0; i < fileLines.length; i += 1) {
    if (fileLines[i] === anchorNeedle) {
      bestAnchor = i - firstNonEmptyIdx;
      break;
    }
  }
  if (bestAnchor < 0) {
    for (let i = 0; i < fileLines.length; i += 1) {
      if (fileLines[i].trim() === anchorTrimmed) {
        bestAnchor = i - firstNonEmptyIdx;
        break;
      }
    }
  }
  if (bestAnchor < 0) return "";

  const clip = (s: string) => (s.length > 180 ? `${s.slice(0, 177)}...` : s);
  for (let k = 0; k < wantLines.length; k += 1) {
    const fileIdx = bestAnchor + k;
    const actual = fileIdx >= 0 && fileIdx < fileLines.length ? fileLines[fileIdx] : "<EOF>";
    if (actual !== wantLines[k]) {
      return (
        ` Closest match starts at line ${Math.max(1, bestAnchor + 1)}; first difference at line ${fileIdx + 1}:\n` +
        `  Expected: ${clip(wantLines[k])}\n` +
        `  Actual:   ${clip(actual)}`
      );
    }
  }
  return "";
}

function findWindowsPowerShell(): string {
  const pwsh = findExecutableOnPath("pwsh");
  if (pwsh) return pwsh;
  const ps = findExecutableOnPath("powershell");
  if (ps) return ps;
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const winPs = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return fs.existsSync(winPs) ? winPs : "powershell";
}

function findWindowsCmd(): string {
  if (process.env.ComSpec && fs.existsSync(process.env.ComSpec)) {
    return process.env.ComSpec;
  }
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const sysCmd = path.join(sysRoot, "System32", "cmd.exe");
  return fs.existsSync(sysCmd) ? sysCmd : "cmd.exe";
}

function findLinuxBash(): string {
  const candidates = ["/bin/bash", "/usr/bin/bash", findExecutableOnPath("bash") || ""];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return "/bin/sh";
}

export function getLinuxEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (!env.PYTHONUTF8) env.PYTHONUTF8 = "1";
  if (!env.PYTHONIOENCODING) env.PYTHONIOENCODING = "utf-8";
  if (!env.LANG && !env.LC_ALL) env.LANG = "C.UTF-8";

  const home = env.HOME || os.homedir();
  const extraDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".cargo", "bin"),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/snap/bin",
  ];
  const existing = (env.PATH || "").split(":").filter(Boolean);
  const seen = new Set(existing);
  const appended: string[] = [];
  for (const d of extraDirs) {
    if (d && !seen.has(d) && fs.existsSync(d)) {
      seen.add(d);
      appended.push(d);
    }
  }
  env.PATH = [...existing, ...appended].join(":");
  return env;
}

export function getPlatformEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return process.platform === "win32" ? getWindowsEnv(baseEnv) : getLinuxEnv(baseEnv);
}

export function getWindowsEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  let rawPath = "";
  let hasPythonUtf8 = false;
  let hasPythonIoEncoding = false;
  for (const [k, v] of Object.entries(baseEnv)) {
    const lk = k.toLowerCase();
    if (lk === "path") {
      if (v) rawPath = rawPath ? `${rawPath};${v}` : v;
    } else {
      env[k] = v;
      if (lk === "pythonutf8" && v) hasPythonUtf8 = true;
      if (lk === "pythonioencoding" && v) hasPythonIoEncoding = true;
    }
  }
  if (!hasPythonUtf8) {
    env.PYTHONUTF8 = "1";
  }
  if (!hasPythonIoEncoding) {
    env.PYTHONIOENCODING = "utf-8";
  }
  const sysRoot = baseEnv.SystemRoot || baseEnv.SYSTEMROOT || process.env.SystemRoot || "C:\\Windows";
  const extraDirs = [
    "C:\\Program Files\\Git\\usr\\bin",
    "C:\\Program Files\\Git\\bin",
    "C:\\Program Files (x86)\\Git\\usr\\bin",
    "C:\\Program Files (x86)\\Git\\bin",
    path.join(baseEnv.LOCALAPPDATA || process.env.LOCALAPPDATA || "", "Programs", "Git", "usr", "bin"),
    path.join(baseEnv.LOCALAPPDATA || process.env.LOCALAPPDATA || "", "Programs", "Git", "bin"),
  ];
  const systemDirs = [
    path.join(sysRoot, "System32"),
    sysRoot,
    path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0"),
  ];

  const lower = rawPath.toLowerCase();
  const prepend = extraDirs.filter((d) => d && fs.existsSync(d) && !lower.includes(d.toLowerCase()));
  const append = systemDirs.filter((d) => d && fs.existsSync(d) && !lower.includes(d.toLowerCase()));
  const parts = [...prepend, ...(rawPath ? [rawPath] : []), ...append];
  env.PATH = parts.join(";");
  return env;
}

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type TaskStatus = "running" | "completed" | "failed" | "timed_out" | "killed";

interface BackgroundTask {
  id: string;
  command: string;
  shell: string;
  cwd: string;
  status: TaskStatus;
  pid?: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  startedAt: number;
  endedAt?: number;
  timeoutMs: number;
  autoBackgrounded?: boolean;
  ownerAgentId?: string;
  ownerAgentName?: string;
  kill: () => void;
  waitForFinish: (maxWaitMs: number) => Promise<boolean>;
}

const MAX_TASK_BUFFER_CHARS = 512_000;
const MAX_STORED_TASKS = 50;

function appendCapped(buf: string, chunk: string): string {
  const next = buf + chunk;
  if (next.length <= MAX_TASK_BUFFER_CHARS) return next;
  return next.slice(next.length - MAX_TASK_BUFFER_CHARS);
}

function tailText(text: string, maxBytes: number): string {
  const b = Buffer.from(text, "utf-8");
  if (b.length <= maxBytes) return text;
  return `...[truncated ${b.length - maxBytes} bytes]...\n` + b.subarray(b.length - maxBytes).toString("utf-8");
}

function hasPosixHeredoc(command: string): boolean {
  return /<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?/.test(command) && !/@['"]\r?\n/.test(command);
}

function hasPowerShellSyntax(command: string): boolean {
  return /\$[A-Za-z_][A-Za-z0-9_]*\s*=|\b(?:Get|Set|New|Remove|Select|Where|ForEach|Write|Invoke|Start|Stop)-[A-Za-z]+\b/i.test(
    command,
  );
}

const PS_CHAIN_HINT =
  "\n[Hint: PowerShell 5.1 does not support `&&` or `||`. Use `;` (and check `$LASTEXITCODE`) or omit `shell` to auto-route to cmd/bash.]";

class BackgroundTaskManager {
  private readonly tasks = new Map<string, BackgroundTask>();
  private readonly onChange?: () => void;

  constructor(onChange?: () => void) {
    this.onChange = onChange;
  }

  public start(opts: {
    command: string;
    shell: string;
    exe: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    ownerAgentId?: string;
    ownerAgentName?: string;
    onCleanup?: () => void;
  }): BackgroundTask {
    const id = `task_${crypto.randomBytes(4).toString("hex")}`;
    let cleaned = false;
    const runCleanup = () => {
      if (cleaned) return;
      cleaned = true;
      try {
        opts.onCleanup?.();
      } catch {
        // ignore cleanup failure
      }
    };

    const waiters = new Set<() => void>();
    const notifyWaiters = () => {
      for (const w of waiters) w();
      waiters.clear();
    };

    const child = spawn(opts.exe, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const task: BackgroundTask = {
      id,
      command: opts.command,
      shell: opts.shell,
      cwd: opts.cwd,
      status: "running",
      pid: child.pid,
      exitCode: null,
      stdout: "",
      stderr: "",
      startedAt: Date.now(),
      timeoutMs: opts.timeoutMs,
      ownerAgentId: opts.ownerAgentId,
      ownerAgentName: opts.ownerAgentName,
      kill: () => {
        if (task.status !== "running") return;
        task.status = "killed";
        this.onChange?.();
        if (child.pid) {
          killProcessTree(child.pid);
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      },
      waitForFinish: (maxWaitMs: number) => {
        if (task.status !== "running") return Promise.resolve(true);
        return new Promise<boolean>((resolve) => {
          let done = false;
          const onFinish = () => {
            if (done) return;
            done = true;
            clearTimeout(waitTimer);
            waiters.delete(onFinish);
            resolve(true);
          };
          const waitTimer = setTimeout(() => {
            if (done) return;
            done = true;
            waiters.delete(onFinish);
            resolve(task.status !== "running");
          }, Math.max(10, maxWaitMs));
          waitTimer.unref?.();
          waiters.add(onFinish);
        });
      },
    };

    const timeoutTimer = setTimeout(() => {
      if (task.status !== "running") return;
      task.status = "timed_out";
      if (child.pid) {
        killProcessTree(child.pid);
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, opts.timeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      task.stdout = appendCapped(task.stdout, chunk.toString("utf-8"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      task.stderr = appendCapped(task.stderr, chunk.toString("utf-8"));
    });

    child.on("error", (err) => {
      clearTimeout(timeoutTimer);
      task.stderr = appendCapped(task.stderr, err.message);
      task.exitCode = 1;
      if (task.status === "running") task.status = "failed";
      task.endedAt = Date.now();
      runCleanup();
      notifyWaiters();
      this.onChange?.();
    });

    child.on("close", (code) => {
      clearTimeout(timeoutTimer);
      task.exitCode = code ?? 1;
      if (task.status === "running") {
        task.status = task.exitCode === 0 ? "completed" : "failed";
      }
      task.endedAt = Date.now();
      runCleanup();
      notifyWaiters();
      this.onChange?.();
    });

    this.tasks.set(id, task);
    this._prune();
    this.onChange?.();
    return task;
  }

  public get(id: string): BackgroundTask | undefined {
    return this.tasks.get(id);
  }

  public list(ownerAgentId?: string): BackgroundTask[] {
    const all = Array.from(this.tasks.values());
    const filtered = ownerAgentId ? all.filter((t) => t.ownerAgentId === ownerAgentId) : all;
    return filtered.sort((a, b) => b.startedAt - a.startedAt);
  }

  public killByOwner(ownerAgentId: string): void {
    for (const t of this.tasks.values()) {
      if (t.status === "running" && t.ownerAgentId === ownerAgentId) {
        t.kill();
      }
    }
  }

  public killAll(): void {
    for (const t of this.tasks.values()) {
      if (t.status === "running") {
        t.kill();
      }
    }
  }

  public formatActiveAutoBackgroundNote(excludeId?: string, ownerAgentId?: string): string {
    const now = Date.now();
    const active = Array.from(this.tasks.values()).filter(
      (t) =>
        t.status === "running" &&
        t.autoBackgrounded &&
        t.id !== excludeId &&
        (!ownerAgentId || t.ownerAgentId === ownerAgentId),
    );
    if (active.length === 0) return "";
    const parts = active.slice(0, 3).map((t) => {
      const elapsed = Math.floor((now - t.startedAt) / 1000);
      const cmd = t.command.replace(/\s+/g, " ").trim().slice(0, 48);
      return `${t.id} (${elapsed}s: "${cmd}")`;
    });
    const extra = active.length > 3 ? ` +${active.length - 3} more` : "";
    return `\n[Active background task(s): ${parts.join(", ")}${extra}. Call task(action="status"|"kill", id="...") if no longer needed.]`;
  }

  private _prune(): void {
    if (this.tasks.size <= MAX_STORED_TASKS) return;
    for (const [id, t] of this.tasks.entries()) {
      if (t.status !== "running") {
        this.tasks.delete(id);
        if (this.tasks.size <= MAX_STORED_TASKS) break;
      }
    }
  }
}

function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // ignore
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

const MAX_SPAWN_BUFFER_BYTES = 2 * 1024 * 1024;

function spawnShell(
  exe: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;

    const child = spawn(exe, args, {
      cwd,
      env,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        killProcessTree(child.pid);
      } else {
        child.kill("SIGKILL");
      }
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutTruncated) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_SPAWN_BUFFER_BYTES) {
        stdoutTruncated = true;
        stdout += "\n[truncated: stdout exceeded 2 MB limit]\n";
      } else {
        stdout += chunk.toString("utf-8");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrTruncated) return;
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_SPAWN_BUFFER_BYTES) {
        stderrTruncated = true;
        stderr += "\n[truncated: stderr exceeded 2 MB limit]\n";
      } else {
        stderr += chunk.toString("utf-8");
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: stderr || err.message, timedOut });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

function computeSimpleUnifiedDiff(
  oldText: string,
  newText: string,
  fileName: string,
): string {
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const ctxStart = Math.max(0, prefix - 2);
  const oldEnd = Math.min(oldLines.length, oldLines.length - suffix + 2);
  const newEnd = Math.min(newLines.length, newLines.length - suffix + 2);

  const lines: string[] = [
    `--- a/${fileName}`,
    `+++ b/${fileName}`,
    `@@ -${ctxStart + 1},${oldEnd - ctxStart} +${ctxStart + 1},${newEnd - ctxStart} @@`,
  ];
  for (let i = ctxStart; i < prefix; i += 1) {
    lines.push(` ${oldLines[i]}`);
  }
  for (let i = prefix; i < oldLines.length - suffix; i += 1) {
    lines.push(`-${oldLines[i]}`);
  }
  for (let i = prefix; i < newLines.length - suffix; i += 1) {
    lines.push(`+${newLines[i]}`);
  }
  for (let i = oldLines.length - suffix; i < oldEnd; i += 1) {
    lines.push(` ${oldLines[i]}`);
  }
  const out = lines.join("\n");
  return out.length > 8000 ? `${out.slice(0, 8000)}\n... [diff truncated]` : out;
}

function tryLoadElectron(): typeof import("electron") | null {
  try {
    // Only resolves when running inside Electron main process
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("electron");
    if (mod && typeof mod === "object" && mod.app) {
      return mod as typeof import("electron");
    }
  } catch {
    // running under plain node --test
  }
  return null;
}

function resizeImageIfPossible(
  raw: Buffer,
  mimeType: string,
  maxDim: number,
  jpegQuality: number,
): { data: Buffer; mimeType: string; info: string } {
  const el = tryLoadElectron();
  if (el?.nativeImage) {
    try {
      const img = el.nativeImage.createFromBuffer(raw);
      if (!img.isEmpty()) {
        const size = img.getSize();
        let target = img;
        let resized = false;
        if (Math.max(size.width, size.height) > maxDim) {
          const scale = maxDim / Math.max(size.width, size.height);
          target = img.resize({
            width: Math.max(1, Math.round(size.width * scale)),
            height: Math.max(1, Math.round(size.height * scale)),
            quality: "best",
          });
          resized = true;
        }
        const outSize = target.getSize();
        if (mimeType === "image/png" && (resized || raw.length > 400_000)) {
          const jpg = target.toJPEG(jpegQuality);
          return {
            data: jpg,
            mimeType: "image/jpeg",
            info: `${outSize.width}x${outSize.height} JPEG (from ${size.width}x${size.height})`,
          };
        }
        if (resized) {
          const outMime = mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
          const outBuf = outMime === "image/jpeg" ? target.toJPEG(jpegQuality) : target.toPNG();
          return {
            data: outBuf,
            mimeType: outMime,
            info: `${outSize.width}x${outSize.height} (from ${size.width}x${size.height})`,
          };
        }
        return { data: raw, mimeType, info: `${size.width}x${size.height}` };
      }
    } catch {
      // fall through to raw
    }
  }
  return { data: raw, mimeType, info: `${raw.length} bytes` };
}

export class PiToolset {
  public readonly config: Config;
  public readonly skills: SkillRegistry;
  public readonly recorder?: FlightRecorder;
  public readonly tasks: BackgroundTaskManager;

  constructor(
    config: Config,
    skills: SkillRegistry,
    recorder?: FlightRecorder,
    onTasksChange?: () => void,
  ) {
    this.config = config;
    this.skills = skills;
    this.recorder = recorder;
    this.tasks = new BackgroundTaskManager(onTasksChange);
  }

  public listRunningTasks(ownerAgentId?: string): RunningTaskSummary[] {
    return this.tasks
      .list(ownerAgentId)
      .filter((t) => t.status === "running")
      .map((t) => ({
        id: t.id,
        command: t.command.replace(/\s+/g, " ").slice(0, 120),
        shell: t.shell,
        cwd: t.cwd,
        startedAt: t.startedAt,
        agentId: t.ownerAgentId,
        agentName: t.ownerAgentName,
      }));
  }

  public killTasksByOwner(ownerAgentId: string): void {
    this.tasks.killByOwner(ownerAgentId);
  }

  public killTaskById(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.status !== "running") return false;
    task.kill();
    return true;
  }

  public previewEstablishPayload(workspaceEpoch: number): string {
    this.skills.refresh(this.config.rootDir, this.config.includeGlobalAgentsSkills);
    return this.skills.buildEstablishPayload({
      workspaceRoot: this.config.rootDir,
      securityMode: this.config.securityMode,
      unrestricted: this.config.unrestricted,
      workspaceEpoch,
      instructions: this.config.instructions,
      mutedSkills: this.config.mutedSkills,
    });
  }

  public killAllTasks(): void {
    this.tasks.killAll();
  }

  public getSystemInstructions(): string {
    const isWin = process.platform === "win32";
    const osName = isWin ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux";
    const elevNote = isWin
      ? "pass `elevated: true` on `bash` when UAC Admin rights are needed."
      : "pass `elevated: true` on `bash` when root (`pkexec`/`sudo`) privileges are needed.";
    const mode = this.config.readOnly
      ? "READ-ONLY"
      : this.config.unrestricted
        ? `FULL PC (cwd: ${this.config.rootDir})`
        : `Jailed workspace: ${this.config.rootDir}`;
    return [
      `You are connected to Pi-MCP Mediator on ${osName} (${mode}, security=${this.config.securityMode}).`,
      "IMPORTANT: Before calling any other tool (`read`, `find`, `grep`, `write`, `edit`, `bash`, `screenshot`, `task`, `parallel`), you MUST call `establish` first to receive Antigravity global instructions and registered `/skill` commands.",
      `Prefer CLI workflows via \`bash\` guided by \`skill(name)\` and \`parallel\` batching over slow sequential tool loops. Long commands auto-background after \`wait_ms\` (default 25s) and return a \`task_id\` for \`task(action='wait'|'status'|'kill')\`; ${elevNote}`,
    ].join("\n");
  }

  public listTools(): Array<Record<string, unknown>> {
    const tools: Array<Record<string, unknown>> = [
      {
        name: "establish",
        description:
          "Initialize a Pi-MCP session (or start your own co-work tab/identity). MUST be called first before any other tool; returns your `agent_id`, global Antigravity directives, workspace context, active security mode, and registered `/skill` CLI commands.",
        annotations: {
          title: "Establish Session & Load AGY Context",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            name: {
              type: "string",
              description: "Optional short friendly name for this agent session/tab (e.g. 'refactoring', 'ui-fixes').",
            },
            cwd: {
              type: "string",
              description: "Optional starting project folder for this agent session.",
            },
            agent_id: {
              type: "string",
              description: "Optional existing agent_id to refresh/re-establish.",
            },
          },
        },
      },
      {
        name: "skill",
        description:
          "Read a registered Antigravity skill's `SKILL.md` (or a sibling reference file inside its folder). Call this when a `/skill` command or domain workflow applies so you know the exact CLI flags to run via `bash`.",
        annotations: {
          title: "Read Registered Skill",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            name: {
              type: "string",
              description: "Skill name (with or without 'skill:/' or leading '/', e.g. 'web-xray', '/cheat-engine', or 'skill:/web-xray').",
            },
            reference_path: {
              type: "string",
              description: "Optional relative file inside the skill directory (e.g. 'references/safety-and-setup.md').",
            },
          },
          required: ["name"],
        },
      },
      {
        name: "read",
        description:
          "Read a file or list a directory. For text files, returns numbered lines (supports offset/limit). For image files (.png, .jpg, .jpeg, .webp, .gif, .bmp), returns the image directly (plus a one-time self-destructing HTTPS download URL when a public tunnel is live). For video files (.mp4, .webm, .mov, .mkv, .avi, .m4v), streams a one-time self-destructing HTTPS download URL without base64 bloat.",
        annotations: {
          title: "Read File or Directory",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "File or directory path (relative to workspace root or absolute).",
            },
            offset: {
              type: "integer",
              description: "1-based starting line number for text files (default: 1).",
              minimum: 1,
            },
            limit: {
              type: "integer",
              description: `Maximum lines to read (default: ${this.config.maxReadLines}).`,
              minimum: 1,
            },
            start_line: {
              type: "integer",
              description: "Optional alias for `offset` (1-based start line).",
              minimum: 1,
            },
            end_line: {
              type: "integer",
              description: "Optional inclusive 1-based end line (overrides `limit` when set).",
              minimum: 1,
            },
          },
          required: ["path"],
        },
      },
      {
        name: "find",
        description:
          "Recursively list files matching a glob pattern (e.g. '*.ts', '*server*'). Skips .git, node_modules, dist, and build directories.",
        annotations: {
          title: "Find Files",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            pattern: {
              type: "string",
              description: "Glob pattern matched against filename or relative path (default: '*').",
            },
            path: {
              type: "string",
              description: "Optional starting directory (defaults to workspace root).",
            },
            max_results: {
              type: "integer",
              description: "Maximum paths to return (default: 200, max: 1000).",
              minimum: 1,
              maximum: 1000,
            },
          },
        },
      },
      {
        name: "grep",
        description:
          "Search text or regular expression matches across files (read-only). Automatically skips binary files and VCS/build directories.",
        annotations: {
          title: "Search File Contents",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            pattern: {
              type: "string",
              description: "Regular expression or plain text to search for.",
            },
            path: {
              type: "string",
              description: "Optional file or directory to search (defaults to workspace root).",
            },
            glob: {
              type: "string",
              description: "Optional filename glob filter (e.g. '*.ts').",
            },
            case_sensitive: {
              type: "boolean",
              description: "Whether the search is case-sensitive (default: false).",
            },
            max_results: {
              type: "integer",
              description: "Maximum matching lines to return (default: 100, max: 500).",
              minimum: 1,
              maximum: 500,
            },
          },
          required: ["pattern"],
        },
      },
      {
        name: "screenshot",
        description:
          "Capture a screenshot of the desktop screen and return it as an image (plus a one-time self-destructing HTTPS download URL when a public tunnel is live, for text-only MCP clients). Optionally saves a copy to a file path.",
        annotations: {
          title: "Capture Screenshot",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            monitor: {
              type: "string",
              enum: ["all", "primary"],
              description: "Which monitor(s) to capture: 'all' (default) or 'primary'.",
            },
            save_path: {
              type: "string",
              description: "Optional path to save the screenshot file.",
            },
            max_width: {
              type: "integer",
              description: `Optional max width/height in pixels (default: ${this.config.maxImageDim}).`,
              minimum: 320,
              maximum: 3840,
            },
          },
        },
      },
    ];

    if (!this.config.readOnly) {
      tools.push(
        {
          name: "write",
          description:
            "Create a new file or overwrite an existing file with full content. Automatically creates parent directories.",
          annotations: {
            title: "Write File",
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: false,
          },
          inputSchema: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "File path (relative to workspace root or absolute).",
              },
              content: {
                type: "string",
                description: "Full text content to write to the file.",
              },
            },
            required: ["path", "content"],
          },
        },
        {
          name: "edit",
          description:
            "Make one or more surgical edits to an existing file. Pass single (`oldText`, `newText`) or `edits: [{ oldText, newText }, ...]`. Every `oldText` must match uniquely; applied atomically so partial failure leaves disk untouched.",
          annotations: {
            title: "Edit File",
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: false,
          },
          inputSchema: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "File path to edit.",
              },
              oldText: {
                type: "string",
                description: "Exact text to find and replace (for single edit).",
              },
              newText: {
                type: "string",
                description: "Replacement text (for single edit).",
              },
              edits: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    oldText: { type: "string" },
                    newText: { type: "string" },
                  },
                  required: ["oldText", "newText"],
                },
                description: "Optional list of sequential edits to apply atomically in one call.",
              },
            },
            required: ["path"],
          },
        },
        {
          name: "bash",
          description:
            process.platform === "win32"
              ? "Execute shell command(s) on the local Windows PC (smart routing across UTF-8 PowerShell .ps1, cmd.exe, and Git Bash). Long single commands auto-background after `wait_ms` (default 25s) and return a `task_id` for `task`. Supports `elevated: true` (UAC) and parallel `commands[]`."
              : "Execute shell command(s) on the local Linux/POSIX machine (native bash/sh/zsh). Long single commands auto-background after `wait_ms` (default 25s) and return a `task_id` for `task`. Supports `elevated: true` (pkexec/sudo) and parallel `commands[]`.",
          annotations: {
            title: "Run Shell Command",
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true,
          },
          inputSchema: {
            type: "object",
            properties: {
              command: {
                type: "string",
                description: "Single shell command or multiline script to execute.",
              },
              commands: {
                type: "array",
                items: { type: "string" },
                description: "Optional list of commands to execute concurrently in parallel.",
              },
              shell: {
                type: "string",
                enum: ["auto", "powershell", "cmd", "bash", "sh", "zsh"],
                description: "Target shell (default: 'auto').",
              },
              cwd: {
                type: "string",
                description: "Optional working directory (defaults to workspace root).",
              },
              timeout: {
                type: "integer",
                description: `Timeout in seconds per command (default: ${this.config.defaultBashTimeout}, max: 600).`,
                minimum: 1,
                maximum: 600,
              },
              wait_ms: {
                type: "integer",
                description:
                  "Max ms to wait synchronously for a single `command` before returning a background `task_id` (default: 25000, 0 = wait up to timeout).",
                minimum: 0,
                maximum: 600000,
              },
              background: {
                type: "boolean",
                description: "If true, return immediately (~500ms) with a background `task_id`.",
              },
              elevated: {
                type: "boolean",
                description:
                  process.platform === "win32"
                    ? "Windows: request Administrator (UAC) elevation via RunAs."
                    : "Linux: request root elevation via pkexec (GUI) or passwordless sudo.",
              },
            },
          },
        },
      );
    }

    tools.push(
      {
        name: "task",
        description:
          "Manage background `bash` tasks: list active/recent tasks, inspect status and recent output, wait for completion, or kill a running task.",
        annotations: {
          title: "Manage Background Tasks",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "status", "wait", "kill"],
              description: "Action to perform on background tasks.",
            },
            id: {
              type: "string",
              description: "Task ID returned by `bash` (required for status/wait/kill).",
            },
            wait_ms: {
              type: "integer",
              description: "Max ms to wait when action='wait' (default: 15000, max: 45000).",
              minimum: 100,
              maximum: 45000,
            },
            tail_bytes: {
              type: "integer",
              description: "Max tail bytes of stdout/stderr to show (default: 12000).",
              minimum: 256,
              maximum: 40000,
            },
            scope: {
              type: "string",
              enum: ["mine", "all"],
              description: "For action='list', 'mine' shows only this agent's tasks (default), 'all' shows all agents' tasks.",
            },
          },
          required: ["action"],
        },
      },
      {
        name: "parallel",
        description:
          "Execute multiple independent tool calls concurrently in one turn (`read`, `find`, `grep`, `skill`, `bash`, `write`, `edit`, `screenshot`, `task`). Every child call obeys the active security mode.",
        annotations: {
          title: "Run Tools in Parallel",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            calls: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              items: {
                type: "object",
                properties: {
                  name: { type: "string", description: "Tool name to execute." },
                  arguments: { type: "object", description: "Tool arguments object." },
                },
                required: ["name"],
              },
              description: "List of tool calls (1 to 20) to run concurrently.",
            },
            max_concurrency: {
              type: "integer",
              minimum: 1,
              maximum: 20,
              description: "Maximum concurrent workers (default: 8).",
            },
          },
          required: ["calls"],
        },
      },
    );

    for (const tool of tools) {
      if (tool.name === "establish") continue;
      const schema = tool.inputSchema as { properties?: Record<string, unknown> } | undefined;
      if (schema && schema.properties && !("agent_id" in schema.properties)) {
        schema.properties.agent_id = {
          type: "string",
          description: "Your co-work agent ID returned by `establish` (e.g. 'id-1872'). Keeps your folder, tasks, permissions, and tab isolated.",
        };
      }
    }

    return tools;
  }

  public resolvePath(rawPath: string, baseDir?: string): string {
    const effectiveBase = baseDir || this.config.rootDir;
    const expanded = rawPath.startsWith("~")
      ? path.join(os.homedir(), rawPath.slice(1))
      : rawPath;
    const candidate = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(effectiveBase, expanded);

    if (!this.config.unrestricted) {
      const rootResolved = path.resolve(this.config.rootDir);
      let rootReal = rootResolved;
      try {
        rootReal = fs.realpathSync(rootResolved);
      } catch {
        rootReal = rootResolved;
      }

      let candReal = candidate;
      const missingParts: string[] = [];
      let probe = candidate;
      for (;;) {
        try {
          const resolved = fs.realpathSync(probe);
          candReal = missingParts.length > 0
            ? path.join(resolved, ...missingParts.reverse())
            : resolved;
          break;
        } catch {
          const parent = path.dirname(probe);
          if (parent === probe) {
            candReal = candidate;
            break;
          }
          missingParts.push(path.basename(probe));
          probe = parent;
        }
      }

      const cmpCand = process.platform === "win32" ? candReal.toLowerCase() : candReal;
      const cmpRoot = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
      const prefix = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
      if (cmpCand !== cmpRoot && !cmpCand.startsWith(prefix)) {
        throw new Error(
          `Path '${candidate}' is outside workspace root '${rootResolved}'. Switch to Full PC access in Pi-MCP Mediator to allow external paths.`,
        );
      }
    }
    return candidate;
  }

  public async callTool(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    let result: ToolResult;
    try {
      switch (name) {
        case "establish":
          return this._toolEstablish(ctx);
        case "skill":
          result = this._toolSkill(args);
          break;
        case "read":
          result = this._toolRead(args, ctx);
          break;
        case "find":
          result = await this._toolFind(args, ctx);
          break;
        case "grep":
          result = await this._toolGrep(args, ctx);
          break;
        case "write":
          this._requireWritable();
          result = this._toolWrite(args, ctx);
          break;
        case "edit":
          this._requireWritable();
          result = this._toolEdit(args, ctx);
          break;
        case "bash":
          this._requireWritable();
          result = await this._toolBash(args, ctx);
          break;
        case "task":
          result = await this._toolTask(args, ctx);
          break;
        case "screenshot":
          result = await this._toolScreenshot(args, ctx);
          break;
        default:
          result = {
            isError: true,
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
          };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      result = {
        isError: true,
        content: [{ type: "text", text: `Error in \`${name}\`: ${msg}` }],
      };
    }

    if (ctx.agentId) {
      const tag = `\n[agent_id: ${ctx.agentId}]`;
      const lastText = [...result.content].reverse().find((c): c is { type: "text"; text: string } => c.type === "text");
      if (lastText) {
        if (!lastText.text.includes(`[agent_id: ${ctx.agentId}]`)) {
          lastText.text += tag;
        }
      } else {
        result.content.push({ type: "text", text: `[agent_id: ${ctx.agentId}]` });
      }
    }
    return result;
  }

  private _requireWritable(): void {
    if (this.config.readOnly) {
      throw new Error("Pi-MCP is running in read-only mode.");
    }
  }

  private _toolEstablish(ctx: ToolContext): ToolResult {
    const payload = this.previewEstablishPayload(ctx.workspaceEpoch);
    if (!ctx.agentId) {
      return { content: [{ type: "text", text: payload }] };
    }
    const header = [
      "# Co-Work Session Ready",
      `- agent_id: \`${ctx.agentId}\``,
      `- name: ${ctx.agentName || ctx.agentId}`,
      `- cwd: ${ctx.cwd || this.config.rootDir}`,
      `- Include \`agent_id: "${ctx.agentId}"\` on every tool call so your folder, background tasks, permissions, and tab stay isolated from other agents.`,
      "",
    ].join("\n");
    return { content: [{ type: "text", text: header + payload }] };
  }

  private _toolSkill(args: Record<string, unknown>): ToolResult {
    const rawName = String(args.name ?? "").trim();
    if (!rawName) {
      throw new Error("`name` is required.");
    }
    const refPath = args.reference_path ? String(args.reference_path) : undefined;
    const doc = this.skills.readSkill(rawName, refPath);
    if (!doc) {
      const available = this.skills
        .listSkills()
        .map((s) => `/${s.name}`)
        .join(", ");
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Skill '${rawName}' not found. Registered skills: ${available || "none"}`,
          },
        ],
      };
    }
    const refFooter =
      doc.references.length > 0 && !refPath
        ? `\n\n---\nAvailable reference files in skill '${doc.name}' (pass \`reference_path\` to read):\n${doc.references.map((r) => `- ${r}`).join("\n")}`
        : "";
    return {
      content: [
        {
          type: "text",
          text: `# Skill: /${doc.name} [${doc.source}]\nPath: ${doc.skillPath}\n\n${doc.content}${refFooter}`,
        },
      ],
    };
  }

  private _toolRead(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
    const rawPath = args.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      const keys = Object.keys(args).filter((k) => k !== "offset" && k !== "limit");
      const hint = keys.includes("command") ? " Did you mean to call `bash`?" : "";
      throw new Error(
        `\`path\` is required for \`read\`${keys.length ? ` (received keys: ${keys.join(", ")})` : ""}.${hint}`,
      );
    }
    const target = this.resolvePath(rawPath, ctx.cwd);
    if (!fs.existsSync(target)) {
      throw new Error(`File not found: ${target}`);
    }
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      const entries = fs
        .readdirSync(target, { withFileTypes: true })
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort();
      const listing = entries.slice(0, 500).join("\n");
      const more = entries.length > 500 ? `\n... (${entries.length - 500} more)` : "";
      return {
        content: [{ type: "text", text: `Directory listing for ${target}:\n${listing}${more}` }],
      };
    }

    const ext = path.extname(target).toLowerCase();
    const imgMime = IMAGE_MIME_TYPES[ext];
    if (imgMime) {
      const raw = fs.readFileSync(target);
      const resized = resizeImageIfPossible(
        raw,
        imgMime,
        this.config.maxImageDim,
        this.config.jpegQuality,
      );
      return {
        content: [
          { type: "text", text: `Image file: ${target} (${resized.info})` },
          {
            type: "image",
            data: resized.data.toString("base64"),
            mimeType: resized.mimeType,
          },
        ],
      };
    }

    const videoMime = VIDEO_MIME_TYPES[ext];
    if (videoMime) {
      if (stat.size > MAX_VIDEO_READ_BYTES) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Video file too large to host (${formatMediaSize(stat.size)} > ${formatMediaSize(MAX_VIDEO_READ_BYTES)} limit): ${target}`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `Video file: ${target} (${formatMediaSize(stat.size)}, ${videoMime})`,
          },
        ],
        _mediaFiles: [{ filePath: target, mimeType: videoMime, size: stat.size }],
      };
    }

    const fd = fs.openSync(target, "r");
    const sampleBuf = Buffer.alloc(Math.min(BINARY_SNIFF_BYTES, stat.size));
    try {
      if (sampleBuf.length > 0) {
        fs.readSync(fd, sampleBuf, 0, sampleBuf.length, 0);
      }
    } finally {
      fs.closeSync(fd);
    }

    if (isBinaryBuffer(sampleBuf)) {
      return {
        content: [
          {
            type: "text",
            text: `Binary file skipped: ${target} (${stat.size.toLocaleString()} bytes). Use a dedicated CLI tool via \`bash\` to inspect binary contents.`,
          },
        ],
      };
    }

    if (stat.size > MAX_TEXT_READ_BYTES) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `File too large to read directly: ${target} (${stat.size.toLocaleString()} bytes, limit: ${MAX_TEXT_READ_BYTES.toLocaleString()} bytes). Use \`grep\` or \`bash\` to inspect slices.`,
          },
        ],
      };
    }

    const rawOffset = args.offset ?? args.start_line ?? 1;
    const offset = Math.max(1, Number(rawOffset) || 1);
    let limit = Math.max(1, Number(args.limit ?? this.config.maxReadLines) || this.config.maxReadLines);
    if (args.end_line !== undefined) {
      const endLine = Math.max(offset, Number(args.end_line) || offset);
      limit = Math.min(limit, endLine - offset + 1);
    }
    const text = fs.readFileSync(target, "utf-8");
    const lines = text.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "" && text.endsWith("\n")) {
      lines.pop();
    }
    const total = lines.length;
    const startIdx = offset - 1;
    const endIdx = Math.min(total, startIdx + limit);
    const selected = lines.slice(startIdx, endIdx);

    const outLines: string[] = [];
    let byteCount = 0;
    let truncated = false;
    let actualEndLine = startIdx;

    for (let i = 0; i < selected.length; i += 1) {
      const formatted = `${startIdx + i + 1}: ${selected[i]}`;
      const lineBytes = Buffer.byteLength(formatted, "utf-8") + (outLines.length > 0 ? 1 : 0);
      if (outLines.length > 0 && byteCount + lineBytes > this.config.maxOutputBytes) {
        truncated = true;
        break;
      }
      if (outLines.length === 0 && lineBytes > this.config.maxOutputBytes) {
        outLines.push(
          Buffer.from(formatted, "utf-8").subarray(0, this.config.maxOutputBytes).toString("utf-8"),
        );
        actualEndLine = startIdx + i + 1;
        truncated = true;
        break;
      }
      outLines.push(formatted);
      byteCount += lineBytes;
      actualEndLine = startIdx + i + 1;
    }

    const body = outLines.join("\n");
    const shownEnd = Math.max(offset, actualEndLine);
    const footer =
      shownEnd < total || truncated
        ? `\n\n[Showing lines ${offset}-${shownEnd} of ${total}. Use offset=${shownEnd + 1} to continue reading.]`
        : "";
    return { content: [{ type: "text", text: `${body}${footer}` }] };
  }

  private async _toolFind(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const base = args.path ? this.resolvePath(String(args.path), ctx.cwd) : ctx.cwd || this.config.rootDir;
    if (!fs.existsSync(base)) throw new Error(`Path not found: ${base}`);
    if (!fs.statSync(base).isDirectory()) throw new Error(`Not a directory: ${base}`);

    const pattern = String(args.pattern || "*");
    const maxResults = Math.min(1000, Math.max(1, Number(args.max_results ?? 200) || 200));
    const regex = globToRegex(pattern, process.platform === "win32");

    const matches: string[] = [];
    let truncated = false;
    let budgetHit = false;
    const deadline = Date.now() + 15_000;
    const maxEntries = 25_000;
    let visited = 0;

    // Breadth-first async walk: skips symlinks/junctions and yields so Electron UI never freezes
    const queue: string[] = [base];
    let qIdx = 0;

    while (qIdx < queue.length && !truncated && !budgetHit) {
      if (Date.now() > deadline || visited >= maxEntries) {
        budgetHit = true;
        break;
      }
      const dir = queue[qIdx];
      qIdx += 1;

      let entries: fs.Dirent[] = [];
      try {
        entries = (await fs.promises.readdir(dir, { withFileTypes: true })).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
      } catch {
        continue;
      }

      for (const e of entries) {
        visited += 1;
        if (visited >= maxEntries) {
          budgetHit = true;
          break;
        }
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!DEFAULT_SKIP_DIRS.has(e.name)) {
            queue.push(full);
          }
        } else if (e.isFile()) {
          const rel = path.relative(base, full).replace(/\\/g, "/");
          if (regex.test(e.name) || regex.test(rel)) {
            matches.push(rel);
            if (matches.length >= maxResults) {
              truncated = true;
              break;
            }
          }
        }
      }

      if (qIdx % 16 === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }

    if (matches.length === 0) {
      const budgetNote = budgetHit ? " (search stopped after 15s / 25,000 entries; narrow `path`)" : "";
      return { content: [{ type: "text", text: `No files matching '${pattern}' in ${base}.${budgetNote}` }] };
    }
    const note = truncated
      ? `\n\n[Stopped at ${maxResults} matches; narrow \`pattern\` or \`path\` for more.]`
      : budgetHit
        ? "\n\n[Stopped after 15s / 25,000 entries; narrow `path` or `pattern` to search deeper.]"
        : "";
    return {
      content: [
        { type: "text", text: `Matches in ${base} (${matches.length}):\n${matches.join("\n")}${note}` },
      ],
    };
  }

  private async _tryRipgrep(
    rawPattern: string,
    target: string,
    fileGlob: string,
    caseSensitive: boolean,
    maxResults: number,
  ): Promise<ToolResult | null> {
    const env = getPlatformEnv();
    const rgExe = findExecutableOnPath("rg", env.PATH);
    if (!rgExe) return null;

    const rgArgs = [
      "--no-heading",
      "--line-number",
      "--color=never",
      "--max-filesize=1M",
      ...(caseSensitive ? [] : ["-i"]),
      ...(fileGlob ? ["--glob", fileGlob] : []),
      "--",
      rawPattern,
      target,
    ];
    const res = await spawnShell(rgExe, rgArgs, path.dirname(target), env, 15_000);
    if (res.timedOut) {
      return {
        isError: false,
        content: [
          {
            type: "text",
            text: `Search timed out after 15s in ${target}. Narrow \`path\` or \`glob\`.\n${res.stdout.slice(0, 4000)}`.trim(),
          },
        ],
      };
    }
    if (res.code === 1 && !res.stdout.trim()) {
      return { content: [{ type: "text", text: `No matches for /${rawPattern}/ in ${target}.` }] };
    }
    if (res.code !== 0 && res.code !== 1) {
      return null;
    }

    const baseForRel = fs.statSync(target).isFile() ? path.dirname(target) : target;
    const rawLines = res.stdout.split(/\r?\n/).filter((l) => l.length > 0);
    let truncated = rawLines.length > maxResults;
    const hits = rawLines.slice(0, maxResults).map((ln) => {
      const normalized = ln.startsWith(baseForRel + path.sep)
        ? ln.slice(baseForRel.length + 1).replace(/\\/g, "/")
        : ln;
      return normalized.length > 340 ? `${normalized.slice(0, 337)}...` : normalized;
    });

    if (hits.length === 0) {
      return { content: [{ type: "text", text: `No matches for /${rawPattern}/ in ${target}.` }] };
    }
    let body = hits.join("\n");
    if (Buffer.byteLength(body, "utf-8") > this.config.maxOutputBytes) {
      body = Buffer.from(body, "utf-8").subarray(0, this.config.maxOutputBytes).toString("utf-8");
      truncated = true;
    }
    const note = truncated ? `\n\n[Truncated at ${hits.length} matches.]` : "";
    return { content: [{ type: "text", text: `${body}${note}` }] };
  }

  private async _toolGrep(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rawPattern = String(args.pattern ?? "");
    if (!rawPattern) throw new Error("`pattern` must not be empty.");
    const caseSensitive = Boolean(args.case_sensitive);
    const flags = caseSensitive ? "" : "i";
    let regex: RegExp;
    try {
      regex = new RegExp(rawPattern, flags);
    } catch (err: unknown) {
      throw new Error(`Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`);
    }

    const target = args.path ? this.resolvePath(String(args.path), ctx.cwd) : ctx.cwd || this.config.rootDir;
    if (!fs.existsSync(target)) throw new Error(`Path not found: ${target}`);

    const fileGlob = String(args.glob || "");
    const globRx = fileGlob ? globToRegex(fileGlob, process.platform === "win32") : null;
    const maxResults = Math.min(500, Math.max(1, Number(args.max_results ?? 100) || 100));

    const rgResult = await this._tryRipgrep(rawPattern, target, fileGlob, caseSensitive, maxResults);
    if (rgResult) return rgResult;

    const stat = await fs.promises.stat(target);
    const hits: string[] = [];
    let truncated = false;
    let budgetHit = false;
    const baseForRel = stat.isFile() ? path.dirname(target) : target;
    const deadline = Date.now() + 15_000;
    const maxEntries = 25_000;
    let visited = 0;

    const scanFile = async (fpath: string) => {
      try {
        const fstat = await fs.promises.stat(fpath);
        if (fstat.size > MAX_GREP_FILE_BYTES) return;
        const buf = await fs.promises.readFile(fpath);
        if (isBinaryBuffer(buf)) return;
        const rel = path.relative(baseForRel, fpath).replace(/\\/g, "/");
        const lines = buf.toString("utf-8").split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          if (regex.test(lines[i])) {
            let clean = lines[i];
            if (clean.length > 300) clean = `${clean.slice(0, 297)}...`;
            hits.push(`${rel}:${i + 1}: ${clean}`);
            if (hits.length >= maxResults) {
              truncated = true;
              return;
            }
          }
        }
      } catch {
        // skip unreadable files
      }
    };

    if (stat.isFile()) {
      await scanFile(target);
    } else {
      // Incremental BFS async walk: scans top-level files first, skips symlinks/junctions, yields to UI
      const queue: string[] = [target];
      let qIdx = 0;

      while (qIdx < queue.length && !truncated && !budgetHit) {
        if (Date.now() > deadline || visited >= maxEntries) {
          budgetHit = true;
          break;
        }
        const dir = queue[qIdx];
        qIdx += 1;

        let entries: fs.Dirent[] = [];
        try {
          entries = (await fs.promises.readdir(dir, { withFileTypes: true })).sort((a, b) =>
            a.name.localeCompare(b.name),
          );
        } catch {
          continue;
        }

        const dirFiles: string[] = [];
        for (const e of entries) {
          visited += 1;
          if (visited >= maxEntries) {
            budgetHit = true;
            break;
          }
          if (e.isSymbolicLink()) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (!DEFAULT_SKIP_DIRS.has(e.name)) {
              queue.push(full);
            }
          } else if (e.isFile()) {
            if (!globRx || globRx.test(e.name)) {
              dirFiles.push(full);
            }
          }
        }

        for (let i = 0; i < dirFiles.length; i += 1) {
          if (truncated || Date.now() > deadline) {
            if (Date.now() > deadline) budgetHit = true;
            break;
          }
          await scanFile(dirFiles[i]);
          if ((i + 1) % 24 === 0) {
            await new Promise<void>((r) => setImmediate(r));
          }
        }

        if (qIdx % 8 === 0) {
          await new Promise<void>((r) => setImmediate(r));
        }
      }
    }

    if (hits.length === 0) {
      const budgetNote = budgetHit ? " (stopped after 15s / 25,000 entries; narrow `path` or `glob`)" : "";
      return { content: [{ type: "text", text: `No matches for /${rawPattern}/ in ${target}.${budgetNote}` }] };
    }

    let body = hits.join("\n");
    if (Buffer.byteLength(body, "utf-8") > this.config.maxOutputBytes) {
      body = Buffer.from(body, "utf-8").subarray(0, this.config.maxOutputBytes).toString("utf-8");
      truncated = true;
    }
    const note = truncated
      ? `\n\n[Truncated at ${hits.length} matches.]`
      : budgetHit
        ? "\n\n[Stopped after 15s / 25,000 entries; narrow `path` or `glob` for more.]"
        : "";
    return { content: [{ type: "text", text: `${body}${note}` }] };
  }

  private _toolWrite(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
    const rawPath = args.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      const keys = Object.keys(args).filter((k) => k !== "content");
      const hint = keys.includes("command") ? " Did you mean to call `bash`?" : "";
      throw new Error(
        `\`path\` is required for \`write\`${keys.length ? ` (received keys: ${keys.join(", ")})` : ""}.${hint}`,
      );
    }
    const target = this.resolvePath(rawPath, ctx.cwd);
    let content = String(args.content ?? "");
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      if (!content.includes("\r\n") && content.includes("\n")) {
        try {
          const sample = fs.readFileSync(target).subarray(0, BINARY_SNIFF_BYTES).toString("utf-8");
          if (sample.includes("\r\n")) {
            content = content.replace(/\n/g, "\r\n");
          }
        } catch {
          // ignore
        }
      }
    }
    atomicWriteText(target, content);
    const bytes = Buffer.byteLength(content, "utf-8");
    return {
      content: [{ type: "text", text: `Wrote ${bytes.toLocaleString()} bytes to ${target}` }],
    };
  }

  private _toolEdit(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
    const rawPath = args.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      const keys = Object.keys(args).filter((k) => k !== "oldText" && k !== "newText" && k !== "edits");
      const hint = keys.includes("command") ? " Did you mean to call `bash`?" : "";
      throw new Error(
        `\`path\` is required for \`edit\`${keys.length ? ` (received keys: ${keys.join(", ")})` : ""}.${hint}`,
      );
    }
    const target = this.resolvePath(rawPath, ctx.cwd);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error(`File not found: ${target}`);
    }

    const editList: Array<{ oldText: string; newText: string }> = [];
    if (Array.isArray(args.edits) && args.edits.length > 0) {
      for (const rawItem of args.edits) {
        if (!rawItem || typeof rawItem !== "object") {
          throw new Error("Each entry in `edits` must be an object with `oldText` and `newText`.");
        }
        const item = rawItem as Record<string, unknown>;
        editList.push({
          oldText: String(item.oldText ?? ""),
          newText: String(item.newText ?? ""),
        });
      }
    } else {
      editList.push({
        oldText: String(args.oldText ?? ""),
        newText: String(args.newText ?? ""),
      });
    }

    for (let i = 0; i < editList.length; i += 1) {
      if (!editList[i].oldText) {
        throw new Error(`Edit ${i + 1}/${editList.length}: \`oldText\` must not be empty.`);
      }
    }

    const original = fs.readFileSync(target, "utf-8");
    let updated = original;

    for (let i = 0; i < editList.length; i += 1) {
      const { oldText, newText } = editList[i];
      let effectiveOld = oldText;
      let effectiveNew = newText;

      let count = updated.split(effectiveOld).length - 1;
      if (count === 0 && updated.includes("\r\n") && !oldText.includes("\r\n")) {
        effectiveOld = oldText.replace(/\n/g, "\r\n");
        effectiveNew = newText.replace(/\n/g, "\r\n");
        count = updated.split(effectiveOld).length - 1;
      }

      if (count === 0) {
        const hint = diagnoseEditMismatch(updated, oldText);
        throw new Error(
          `Edit ${i + 1}/${editList.length}: \`oldText\` not found in ${target}.${hint} No changes written; read the file first to copy exact lines.`,
        );
      }
      if (count > 1) {
        throw new Error(
          `Edit ${i + 1}/${editList.length}: \`oldText\` matched ${count} locations in ${target}. No changes written; include more surrounding context.`,
        );
      }
      updated = updated.replace(effectiveOld, () => effectiveNew);
    }

    atomicWriteText(target, updated);
    const diff = computeSimpleUnifiedDiff(original, updated, path.basename(target));
    const countLabel = editList.length > 1 ? ` (${editList.length} edits)` : "";
    return {
      content: [{ type: "text", text: `Edited ${target}${countLabel}:\n\`\`\`diff\n${diff}\n\`\`\`` }],
    };
  }

  private _preparePowerShellSpawn(command: string): {
    exe: string;
    args: string[];
    shellLabel: string;
    cleanup: () => void;
  } {
    const psExe = findWindowsPowerShell();
    const tmpPs1 = path.join(
      os.tmpdir(),
      `pi_mcp_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.ps1`,
    );
    const wrapped = [
      "\uFEFF$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      command,
      "if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
      "elseif (-not $?) { exit 1 }",
    ].join("\r\n");
    fs.writeFileSync(tmpPs1, wrapped, "utf-8");
    return {
      exe: psExe,
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tmpPs1],
      shellLabel: "powershell",
      cleanup: () => {
        try {
          if (fs.existsSync(tmpPs1)) fs.unlinkSync(tmpPs1);
        } catch {
          // ignore
        }
      },
    };
  }

  private _prepareCmdSpawn(command: string): {
    exe: string;
    args: string[];
    shellLabel: string;
    cleanup: () => void;
  } {
    const cmdExe = findWindowsCmd();
    const tmpCmd = path.join(
      os.tmpdir(),
      `pi_mcp_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.cmd`,
    );
    const wrapped = `@echo off\r\nchcp 65001 >nul\r\n${command}\r\n`;
    fs.writeFileSync(tmpCmd, wrapped, "utf-8");
    return {
      exe: cmdExe,
      args: ["/d", "/c", tmpCmd],
      shellLabel: "cmd",
      cleanup: () => {
        try {
          if (fs.existsSync(tmpCmd)) fs.unlinkSync(tmpCmd);
        } catch {
          // ignore
        }
      },
    };
  }

  private _prepareBashSpawn(command: string, bashExe: string): {
    exe: string;
    args: string[];
    shellLabel: string;
    cleanup: () => void;
  } {
    const tmpSh = path.join(
      os.tmpdir(),
      `pi_mcp_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.sh`,
    );
    const body = command.replace(/\r\n/g, "\n") + "\n";
    fs.writeFileSync(tmpSh, body, "utf-8");
    return {
      exe: bashExe,
      args: [tmpSh],
      shellLabel: "bash",
      cleanup: () => {
        try {
          if (fs.existsSync(tmpSh)) fs.unlinkSync(tmpSh);
        } catch {
          // ignore
        }
      },
    };
  }

  private _prepareElevatedPsSpawn(command: string, cwd: string): {
    exe: string;
    args: string[];
    shellLabel: string;
    cleanup: () => void;
  } {
    const psExe = findWindowsPowerShell();
    const tag = `pi_mcp_elev_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const userPs1 = path.join(os.tmpdir(), `${tag}_user.ps1`);
    const wrapPs1 = path.join(os.tmpdir(), `${tag}_wrap.ps1`);
    const outerPs1 = path.join(os.tmpdir(), `${tag}_outer.ps1`);
    const outFile = path.join(os.tmpdir(), `${tag}_out.txt`);
    const errFile = path.join(os.tmpdir(), `${tag}_err.txt`);
    const exitFile = path.join(os.tmpdir(), `${tag}_exit.txt`);
    const sq = (p: string) => p.replace(/'/g, "''");

    const userContent = [
      "\uFEFF$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      `Set-Location -LiteralPath '${sq(cwd)}'`,
      command,
      "if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
      "elseif (-not $?) { exit 1 }",
    ].join("\r\n");
    fs.writeFileSync(userPs1, userContent, "utf-8");

    const wrapContent = [
      "\uFEFF$ErrorActionPreference = 'Continue'",
      `& '${sq(psExe)}' -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '${sq(userPs1)}' 1> '${sq(outFile)}' 2> '${sq(errFile)}'`,
      "$code = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } elseif ($?) { 0 } else { 1 }",
      `Set-Content -LiteralPath '${sq(exitFile)}' -Value $code -Encoding ascii -NoNewline`,
      "exit $code",
    ].join("\r\n");
    fs.writeFileSync(wrapPs1, wrapContent, "utf-8");

    const outerContent = [
      "\uFEFF$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "try {",
      `  $p = Start-Process -FilePath '${sq(psExe)}' -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File','${sq(wrapPs1)}') -Verb RunAs -Wait -PassThru -ErrorAction Stop`,
      `  if (Test-Path -LiteralPath '${sq(outFile)}') {`,
      `    $o = [System.IO.File]::ReadAllText('${sq(outFile)}', [System.Text.Encoding]::UTF8)`,
      "    if ($o) { [Console]::Out.Write($o) }",
      "  }",
      `  if (Test-Path -LiteralPath '${sq(errFile)}') {`,
      `    $e = [System.IO.File]::ReadAllText('${sq(errFile)}', [System.Text.Encoding]::UTF8)`,
      "    if ($e) { [Console]::Error.Write($e) }",
      "  }",
      "  $code = 0",
      `  if (Test-Path -LiteralPath '${sq(exitFile)}') {`,
      `    $rawCode = (Get-Content -LiteralPath '${sq(exitFile)}' -Raw).Trim()`,
      "    [void][int]::TryParse($rawCode, [ref]$code)",
      "  } elseif ($null -ne $p.ExitCode) {",
      "    $code = [int]$p.ExitCode",
      "  }",
      "  exit $code",
      "} catch {",
      "  [Console]::Error.WriteLine($_.Exception.Message)",
      "  exit 1",
      "}",
    ].join("\r\n");
    fs.writeFileSync(outerPs1, outerContent, "utf-8");

    return {
      exe: psExe,
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", outerPs1],
      shellLabel: "powershell-elevated",
      cleanup: () => {
        for (const f of [userPs1, wrapPs1, outerPs1, outFile, errFile, exitFile]) {
          try {
            if (fs.existsSync(f)) fs.unlinkSync(f);
          } catch {
            // ignore
          }
        }
      },
    };
  }

  private _detectShellRoute(command: string, requestedShell: string): "powershell" | "cmd" | "bash" {
    if (requestedShell === "powershell" && hasPosixHeredoc(command) && findWindowsBash()) {
      return "bash";
    }
    if (requestedShell === "powershell" || requestedShell === "cmd" || requestedShell === "bash") {
      return requestedShell;
    }
    if (hasPowerShellSyntax(command) && !hasPosixHeredoc(command)) {
      return "powershell";
    }
    const hasPosixSignals =
      hasPosixHeredoc(command) ||
      /\b(?:ls\s+-|head\s+-|tail\s+-|wc\s+-|grep\s+|awk\s+|sed\s+|cut\s+|xargs\b|export\s+|chmod\s+|chown\s+|cat\s+|find\s+\.\s+-)|2>\/dev\/null|>\s*\/dev\/null|\[\[/.test(
        command,
      );
    if (hasPosixSignals && findWindowsBash()) {
      return "bash";
    }
    const hasCmdSignals =
      /(?:^|\&\&|\|\||;)\s*(?:dir\s+\/|copy\s+\/|xcopy\s+|robocopy\s+|findstr\s+|mklink\s+|set\s+[A-Za-z0-9_]+=)/im.test(
        command,
      ) || /%[A-Za-z0-9_]+%/.test(command);
    if (hasCmdSignals) {
      return "cmd";
    }
    return "powershell";
  }

  private async _runPowerShellFile(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ): Promise<ExecResult> {
    const spec = this._preparePowerShellSpawn(command);
    try {
      return await spawnShell(spec.exe, spec.args, cwd, env, timeoutMs);
    } finally {
      spec.cleanup();
    }
  }

  private async _runCmdFile(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ): Promise<ExecResult> {
    const spec = this._prepareCmdSpawn(command);
    try {
      return await spawnShell(spec.exe, spec.args, cwd, env, timeoutMs);
    } finally {
      spec.cleanup();
    }
  }

  private async _runBashFile(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ): Promise<ExecResult> {
    const bashExe = findWindowsBash();
    if (!bashExe) {
      return this._runPowerShellFile(command, cwd, env, timeoutMs);
    }
    const spec = this._prepareBashSpawn(command, bashExe);
    try {
      return await spawnShell(spec.exe, spec.args, cwd, env, timeoutMs);
    } finally {
      spec.cleanup();
    }
  }

  private async _executeSingleShellCommand(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutSec: number,
    requestedShell: string,
  ): Promise<{ res: ExecResult; elapsedSec: string; usedShell: string }> {
    const started = Date.now();
    const timeoutMs = timeoutSec * 1000;
    const isWin = process.platform === "win32";
    let res: ExecResult;
    let usedShell = requestedShell;

    if (!isWin) {
      const spec = this._prepareLinuxSpawn(command, requestedShell);
      usedShell = spec.shellLabel;
      try {
        res = await spawnShell(spec.exe, spec.args, cwd, env, timeoutMs);
      } finally {
        spec.cleanup();
      }
    } else {
      const primaryRoute = this._detectShellRoute(command, requestedShell);
      usedShell = primaryRoute;

      if (primaryRoute === "bash") {
        const bashExe = findWindowsBash();
        if (bashExe) {
          res = await this._runBashFile(command, cwd, env, timeoutMs);
        } else {
          usedShell = "powershell";
          res = await this._runPowerShellFile(command, cwd, env, timeoutMs);
        }
      } else if (primaryRoute === "cmd") {
        res = await this._runCmdFile(command, cwd, env, timeoutMs);
      } else {
        res = await this._runPowerShellFile(command, cwd, env, timeoutMs);
      }

      if (!res.timedOut && res.code !== 0) {
        const bashExe = findWindowsBash();
        const psRedirectErr =
          primaryRoute === "powershell" &&
          res.stderr.includes("The '<' operator is reserved for future use");
        const psChainSeparatorErr =
          primaryRoute === "powershell" &&
          res.stderr.includes("is not a valid statement separator");
        const canFallbackChain = psChainSeparatorErr && !hasPowerShellSyntax(command);
        const autoPsErr =
          requestedShell === "auto" &&
          primaryRoute === "powershell" &&
          (psChainSeparatorErr ||
            res.stderr.includes("ParserError") ||
            res.stderr.includes("ParameterBindingException") ||
            res.stderr.includes("NamedParameterNotFound") ||
            res.stderr.includes("CommandNotFoundException") ||
            res.stderr.includes("UnexpectedToken"));

        if (psRedirectErr && bashExe) {
          const remBash = Math.max(1000, timeoutMs - (Date.now() - started));
          res = await this._runBashFile(command, cwd, env, remBash);
          usedShell = "bash";
        } else if (autoPsErr || canFallbackChain) {
          const preferBash =
            (hasPosixHeredoc(command) || /\b(ls|head|tail|wc|grep|awk|sed|cat|cut|xargs)\b/.test(command)) &&
            Boolean(bashExe);

          if (preferBash && bashExe) {
            const remBash = Math.max(1000, timeoutMs - (Date.now() - started));
            const bRes = await this._runBashFile(command, cwd, env, remBash);
            if (bRes.code === 0) {
              res = bRes;
              usedShell = "bash";
            } else {
              const remCmd = Math.max(1000, timeoutMs - (Date.now() - started));
              const cRes = await this._runCmdFile(command, cwd, env, remCmd);
              if (cRes.code === 0) {
                res = cRes;
                usedShell = "cmd";
              } else {
                res = bRes;
                usedShell = "bash";
              }
            }
          } else {
            const remCmd = Math.max(1000, timeoutMs - (Date.now() - started));
            const cRes = await this._runCmdFile(command, cwd, env, remCmd);
            if (cRes.code === 0) {
              res = cRes;
              usedShell = "cmd";
            } else if (bashExe) {
              const remBash = Math.max(1000, timeoutMs - (Date.now() - started));
              const bRes = await this._runBashFile(command, cwd, env, remBash);
              if (bRes.code === 0) {
                res = bRes;
                usedShell = "bash";
              }
            }
          }
        } else if (psChainSeparatorErr) {
          res.stderr = `${res.stderr}${PS_CHAIN_HINT}`;
        }
      }
    }

    const elapsedSec = ((Date.now() - started) / 1000).toFixed(2);
    this.recorder?.boundary("shell_exec", {
      command,
      shell: usedShell,
      cwd,
      exitCode: res.code,
      timedOut: res.timedOut,
      elapsedSec,
      stdout: res.stdout,
      stderr: res.stderr,
    });
    return { res, elapsedSec, usedShell };
  }

  private _formatSingleExecOutput(
    res: ExecResult,
    elapsedSec: string,
    cwd: string,
    timeoutSec: number,
    usedShell: string,
  ): { isError: boolean; text: string } {
    if (res.timedOut) {
      return {
        isError: true,
        text: `Command timed out after ${timeoutSec}s (shell=${usedShell}).\nPartial stdout:\n${res.stdout}\nPartial stderr:\n${res.stderr}`,
      };
    }

    let combined = res.stdout;
    if (res.stderr) {
      if (combined && !combined.endsWith("\n")) combined += "\n";
      combined += res.stderr;
    }

    let note = "";
    const outBuf = Buffer.from(combined, "utf-8");
    if (outBuf.length > this.config.maxOutputBytes) {
      const logPath = path.join(os.tmpdir(), `pi_mcp_bash_${Date.now()}.log`);
      fs.writeFileSync(logPath, combined, "utf-8");
      combined = outBuf.subarray(outBuf.length - this.config.maxOutputBytes).toString("utf-8");
      note = `\n[Output truncated to last ${this.config.maxOutputBytes} bytes. Full log saved to: ${logPath}]`;
    }

    const header = `exit_code=${res.code} (${elapsedSec}s, shell=${usedShell}) cwd=${cwd}`;
    return {
      isError: res.code !== 0,
      text: `${header}\n${combined}${note}`.trim(),
    };
  }

  private _formatRunningTaskText(task: BackgroundTask, elapsedSec: string, tailBytes: number): string {
    const outTail = task.stdout ? tailText(task.stdout, Math.min(tailBytes, 4000)) : "(none yet)";
    const errTail = task.stderr ? tailText(task.stderr, Math.min(tailBytes, 2000)) : "(none)";
    return [
      `status=running task_id=${task.id} (elapsed=${elapsedSec}s, shell=${task.shell}) cwd=${task.cwd}`,
      `Command is still running in the background. Use task(action="wait"|"status"|"kill", id="${task.id}") to monitor or stop it.`,
      `Partial stdout:\n${outTail}`,
      `Partial stderr:\n${errTail}`,
    ].join("\n");
  }

  private _prepareLinuxElevatedSpawn(command: string, cwd: string): {
    exe: string;
    args: string[];
    shellLabel: string;
    cleanup: () => void;
  } {
    const bashExe = findLinuxBash();
    const tmpSh = path.join(
      os.tmpdir(),
      `pi_mcp_elev_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.sh`,
    );
    const sq = (p: string) => p.replace(/'/g, "'\\''");
    const body = `cd '${sq(cwd)}' || exit 1\n${command.replace(/\r\n/g, "\n")}\n`;
    fs.writeFileSync(tmpSh, body, { encoding: "utf-8", mode: 0o700 });
    const cleanup = () => {
      try {
        if (fs.existsSync(tmpSh)) fs.unlinkSync(tmpSh);
      } catch {
        // ignore
      }
    };

    const hasGui = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
    const pkexecExe = findExecutableOnPath("pkexec");
    if (pkexecExe && hasGui) {
      return {
        exe: pkexecExe,
        args: ["env", "PYTHONUTF8=1", "PYTHONIOENCODING=utf-8", bashExe, tmpSh],
        shellLabel: "bash-pkexec",
        cleanup,
      };
    }

    const sudoExe = findExecutableOnPath("sudo");
    if (sudoExe) {
      return {
        exe: sudoExe,
        args: ["-n", bashExe, tmpSh],
        shellLabel: "bash-sudo",
        cleanup,
      };
    }

    cleanup();
    throw new Error("Elevated execution on Linux requires `pkexec` (PolicyKit) or passwordless `sudo`.");
  }

  private _prepareLinuxSpawn(command: string, requestedShell: string): {
    exe: string;
    args: string[];
    shellLabel: string;
    cleanup: () => void;
  } {
    let exe: string;
    let label: string;
    if (requestedShell === "sh") {
      exe = "/bin/sh";
      label = "sh";
    } else if (requestedShell === "zsh") {
      const zsh = findExecutableOnPath("zsh");
      exe = zsh || findLinuxBash();
      label = zsh ? "zsh" : path.basename(exe);
    } else {
      exe = findLinuxBash();
      label = path.basename(exe);
    }
    const spec = this._prepareBashSpawn(command, exe);
    return { ...spec, shellLabel: label };
  }

  private _prepareSingleSpawn(
    command: string,
    cwd: string,
    requestedShell: string,
    elevated: boolean,
  ): { exe: string; args: string[]; shellLabel: string; cleanup: () => void } {
    if (process.platform !== "win32") {
      if (elevated) {
        return this._prepareLinuxElevatedSpawn(command, cwd);
      }
      return this._prepareLinuxSpawn(command, requestedShell);
    }
    if (elevated) {
      return this._prepareElevatedPsSpawn(command, cwd);
    }
    const route = this._detectShellRoute(command, requestedShell);
    if (route === "bash") {
      const bashExe = findWindowsBash();
      if (bashExe) return this._prepareBashSpawn(command, bashExe);
      return this._preparePowerShellSpawn(command);
    }
    if (route === "cmd") {
      return this._prepareCmdSpawn(command);
    }
    return this._preparePowerShellSpawn(command);
  }

  private async _toolBash(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const cwd = args.cwd ? this.resolvePath(String(args.cwd), ctx.cwd) : ctx.cwd || this.config.rootDir;
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`Working directory not found: ${cwd}`);
    }
    const timeoutSec = Math.min(
      600,
      Math.max(1, Number(args.timeout ?? this.config.defaultBashTimeout) || this.config.defaultBashTimeout),
    );
    const requestedShell = String(args.shell || "auto");
    const elevated = args.elevated === true;
    const env = getPlatformEnv();

    const batchCommands = Array.isArray(args.commands)
      ? args.commands.map((c) => String(c)).filter((c) => c.trim().length > 0)
      : [];

    if (batchCommands.length > 0) {
      const results = await Promise.all(
        batchCommands.map(async (cmd, idx) => {
          const { res, elapsedSec, usedShell } = await this._executeSingleShellCommand(
            cmd,
            cwd,
            env,
            timeoutSec,
            requestedShell,
          );
          const formatted = this._formatSingleExecOutput(res, elapsedSec, cwd, timeoutSec, usedShell);
          return {
            isError: formatted.isError,
            block: `[${idx + 1}/${batchCommands.length}] $ ${cmd}\n${formatted.text}`,
          };
        }),
      );
      const anyErr = results.some((r) => r.isError);
      const activeNote = this.tasks.formatActiveAutoBackgroundNote(undefined, ctx.agentId);
      return {
        isError: anyErr,
        content: [{ type: "text", text: results.map((r) => r.block).join("\n\n---\n\n") + activeNote }],
      };
    }

    const command = String(args.command ?? "");
    if (!command.trim()) {
      throw new Error("Either `command` or `commands` is required.");
    }

    const timeoutMs = timeoutSec * 1000;
    const background = args.background === true;
    let waitMs: number;
    if (typeof args.wait_ms === "number" && Number.isFinite(args.wait_ms)) {
      waitMs = args.wait_ms <= 0 ? timeoutMs : Math.min(timeoutMs, Math.max(100, args.wait_ms));
    } else if (background) {
      waitMs = Math.min(timeoutMs, 500);
    } else {
      waitMs = Math.min(timeoutMs, 25_000);
    }

    const started = Date.now();
    const spawnSpec = this._prepareSingleSpawn(command, cwd, requestedShell, elevated);
    const task = this.tasks.start({
      command,
      shell: spawnSpec.shellLabel,
      exe: spawnSpec.exe,
      args: spawnSpec.args,
      cwd,
      env,
      timeoutMs,
      ownerAgentId: ctx.agentId,
      ownerAgentName: ctx.agentName,
      onCleanup: spawnSpec.cleanup,
    });

    const finished = await task.waitForFinish(waitMs);
    if (!finished) {
      if (!background) {
        task.autoBackgrounded = true;
      }
      const elapsedSec = ((Date.now() - started) / 1000).toFixed(2);
      this.recorder?.boundary("shell_exec", {
        command,
        shell: task.shell,
        cwd,
        status: "running",
        taskId: task.id,
        elapsedSec,
      });
      const activeNote = this.tasks.formatActiveAutoBackgroundNote(task.id, ctx.agentId);
      return {
        isError: false,
        content: [{ type: "text", text: this._formatRunningTaskText(task, elapsedSec, 12_000) + activeNote }],
      };
    }

    let chainHintSuffix = "";
    if (
      process.platform === "win32" &&
      !elevated &&
      task.status !== "timed_out" &&
      (task.exitCode ?? 1) !== 0
    ) {
      const bashExe = findWindowsBash();
      const stderr = task.stderr;
      const psRedirectErr =
        task.shell === "powershell" && stderr.includes("The '<' operator is reserved for future use");
      const psChainSeparatorErr =
        task.shell === "powershell" && stderr.includes("is not a valid statement separator");
      const canFallbackChain = psChainSeparatorErr && !hasPowerShellSyntax(command);
      const autoPsErr =
        requestedShell === "auto" &&
        task.shell === "powershell" &&
        (psChainSeparatorErr ||
          stderr.includes("ParserError") ||
          stderr.includes("ParameterBindingException") ||
          stderr.includes("NamedParameterNotFound") ||
          stderr.includes("CommandNotFoundException") ||
          stderr.includes("UnexpectedToken"));

      let fallbackSpec: { exe: string; args: string[]; shellLabel: string; cleanup: () => void } | null = null;
      if (psRedirectErr && bashExe) {
        fallbackSpec = this._prepareBashSpawn(command, bashExe);
      } else if (autoPsErr || canFallbackChain) {
        const preferBash =
          (hasPosixHeredoc(command) ||
            /\b(ls|head|tail|wc|grep|awk|sed|cat|cut|xargs)\b/.test(command)) &&
          Boolean(bashExe);
        if (preferBash && bashExe) {
          fallbackSpec = this._prepareBashSpawn(command, bashExe);
        } else {
          fallbackSpec = this._prepareCmdSpawn(command);
        }
      } else if (psChainSeparatorErr) {
        chainHintSuffix = PS_CHAIN_HINT;
      }

      if (fallbackSpec) {
        const remWait = Math.max(1000, waitMs - (Date.now() - started));
        const remTimeout = Math.max(1000, timeoutMs - (Date.now() - started));
        const fbTask = this.tasks.start({
          command,
          shell: fallbackSpec.shellLabel,
          exe: fallbackSpec.exe,
          args: fallbackSpec.args,
          cwd,
          env,
          timeoutMs: remTimeout,
          ownerAgentId: ctx.agentId,
          ownerAgentName: ctx.agentName,
          onCleanup: fallbackSpec.cleanup,
        });
        const fbDone = await fbTask.waitForFinish(remWait);
        if (!fbDone) {
          if (!background) {
            fbTask.autoBackgrounded = true;
          }
          const elapsedSec = ((Date.now() - started) / 1000).toFixed(2);
          const activeNote = this.tasks.formatActiveAutoBackgroundNote(fbTask.id, ctx.agentId);
          return {
            isError: false,
            content: [{ type: "text", text: this._formatRunningTaskText(fbTask, elapsedSec, 12_000) + activeNote }],
          };
        }
        if (fbTask.exitCode === 0 || psRedirectErr) {
          const fbRes: ExecResult = {
            code: fbTask.exitCode ?? 1,
            stdout: fbTask.stdout,
            stderr: fbTask.stderr,
            timedOut: fbTask.status === "timed_out",
          };
          const elapsedSec = ((Date.now() - started) / 1000).toFixed(2);
          this.recorder?.boundary("shell_exec", {
            command,
            shell: fbTask.shell,
            cwd,
            exitCode: fbRes.code,
            timedOut: fbRes.timedOut,
            elapsedSec,
            stdout: fbRes.stdout,
            stderr: fbRes.stderr,
          });
          const formatted = this._formatSingleExecOutput(fbRes, elapsedSec, cwd, timeoutSec, fbTask.shell);
          const activeNote = this.tasks.formatActiveAutoBackgroundNote(undefined, ctx.agentId);
          return { isError: formatted.isError, content: [{ type: "text", text: formatted.text + activeNote }] };
        }
        if (psChainSeparatorErr) {
          chainHintSuffix = PS_CHAIN_HINT;
        }
      }
    }

    const res: ExecResult = {
      code: task.exitCode ?? 1,
      stdout: task.stdout,
      stderr: task.stderr,
      timedOut: task.status === "timed_out",
    };
    const elapsedSec = ((Date.now() - started) / 1000).toFixed(2);
    this.recorder?.boundary("shell_exec", {
      command,
      shell: task.shell,
      cwd,
      exitCode: res.code,
      timedOut: res.timedOut,
      elapsedSec,
      stdout: res.stdout,
      stderr: res.stderr,
    });
    const formatted = this._formatSingleExecOutput(res, elapsedSec, cwd, timeoutSec, task.shell);
    const activeNote = this.tasks.formatActiveAutoBackgroundNote(undefined, ctx.agentId);
    return {
      isError: formatted.isError,
      content: [{ type: "text", text: formatted.text + chainHintSuffix + activeNote }],
    };
  }

  private async _toolTask(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const action = String(args.action ?? "list").toLowerCase();
    const tailBytes = Math.min(40_000, Math.max(256, Number(args.tail_bytes ?? 12_000) || 12_000));

    if (action === "list") {
      const scope = String(args.scope ?? "mine").toLowerCase();
      const filterOwner = scope === "all" ? undefined : ctx.agentId;
      const items = this.tasks.list(filterOwner);
      if (items.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: filterOwner
                ? `No background tasks recorded for ${filterOwner}.`
                : "No background tasks recorded yet.",
            },
          ],
        };
      }
      const lines = items.map((t) => {
        const elapsed = (((t.endedAt ?? Date.now()) - t.startedAt) / 1000).toFixed(1);
        const cmdPreview = t.command.replace(/\s+/g, " ").slice(0, 80);
        const ownerTag = t.ownerAgentId ? ` | agent=${t.ownerAgentId}` : "";
        return `${t.id} | status=${t.status} | exit=${t.exitCode ?? "-"} | ${elapsed}s | shell=${t.shell}${ownerTag} | ${cmdPreview}`;
      });
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    const id = String(args.id ?? "").trim();
    if (!id) throw new Error("`id` is required for `task` status/wait/kill.");
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Unknown task ID: ${id}`);
    if (ctx.agentId && task.ownerAgentId && task.ownerAgentId !== ctx.agentId) {
      throw new Error(
        `Task '${id}' belongs to another agent (${task.ownerAgentId}), not '${ctx.agentId}'.`,
      );
    }

    if (action === "kill") {
      if (task.status === "running") {
        task.kill();
        await task.waitForFinish(1500);
      }
      return {
        content: [
          {
            type: "text",
            text: `task_id=${task.id} status=${task.status} exit_code=${task.exitCode ?? "null"}`,
          },
        ],
      };
    }

    if (action === "wait" && task.status === "running") {
      const waitMs = Math.min(45_000, Math.max(100, Number(args.wait_ms ?? 15_000) || 15_000));
      await task.waitForFinish(waitMs);
    }

    const elapsedSec = (((task.endedAt ?? Date.now()) - task.startedAt) / 1000).toFixed(2);
    if (task.status === "running") {
      return {
        isError: false,
        content: [{ type: "text", text: this._formatRunningTaskText(task, elapsedSec, tailBytes) }],
      };
    }

    const execRes: ExecResult = {
      code: task.exitCode ?? 1,
      stdout: task.stdout ? tailText(task.stdout, tailBytes) : "",
      stderr: task.stderr ? tailText(task.stderr, Math.min(tailBytes, 8000)) : "",
      timedOut: task.status === "timed_out",
    };
    const formatted = this._formatSingleExecOutput(
      execRes,
      elapsedSec,
      task.cwd,
      Math.round(task.timeoutMs / 1000),
      task.shell,
    );
    return {
      isError: formatted.isError,
      content: [{ type: "text", text: `task_id=${task.id} status=${task.status}\n${formatted.text}` }],
    };
  }

  public async captureScreenBytes(monitor: "all" | "primary", maxDim: number): Promise<Buffer> {
    const el = tryLoadElectron();
    if (el?.desktopCapturer && el?.screen) {
      try {
        const primary = el.screen.getPrimaryDisplay();
        const targetSize = {
          width: Math.min(maxDim, primary.size.width * (primary.scaleFactor || 1)),
          height: Math.min(maxDim, primary.size.height * (primary.scaleFactor || 1)),
        };
        const sources = await el.desktopCapturer.getSources({
          types: ["screen"],
          thumbnailSize: targetSize,
        });
        if (sources.length > 0) {
          const chosen =
            monitor === "primary"
              ? sources.find((s) => s.display_id === String(primary.id)) || sources[0]
              : sources[0];
          const png = chosen.thumbnail.toPNG();
          if (png.length > 0) return png;
        }
      } catch {
        // fall through to PowerShell capture
      }
    }

    const tmpPng = path.join(os.tmpdir(), `pi_mcp_shot_${Date.now()}.png`);
    if (process.platform !== "win32") {
      return this._captureLinuxScreenFallback(tmpPng);
    }

    const boundsExpr =
      monitor === "primary"
        ? "$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds"
        : "$b = [System.Windows.Forms.SystemInformation]::VirtualScreen";
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms,System.Drawing",
      boundsExpr,
      "$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)",
      "$g = [System.Drawing.Graphics]::FromImage($bmp)",
      "$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)",
      `$bmp.Save('${tmpPng.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
      "$g.Dispose(); $bmp.Dispose()",
    ].join("; ");

    try {
      const res = await spawnShell(
        findWindowsPowerShell(),
        ["-NoProfile", "-NonInteractive", "-Command", ps],
        this.config.rootDir,
        getWindowsEnv(),
        15_000,
      );
      if (res.code !== 0 || !fs.existsSync(tmpPng)) {
        throw new Error(res.stderr.trim() || "Screen capture failed.");
      }
      return fs.readFileSync(tmpPng);
    } finally {
      try {
        if (fs.existsSync(tmpPng)) fs.unlinkSync(tmpPng);
      } catch {
        // ignore
      }
    }
  }

  private async _captureLinuxScreenFallback(tmpPng: string): Promise<Buffer> {
    const env = getLinuxEnv();
    const isWayland =
      env.XDG_SESSION_TYPE === "wayland" || Boolean(env.WAYLAND_DISPLAY);

    const candidates: Array<{ bin: string; args: string[] }> = isWayland
      ? [
          { bin: "grim", args: [tmpPng] },
          { bin: "gnome-screenshot", args: ["-f", tmpPng] },
          { bin: "spectacle", args: ["-b", "-n", "-o", tmpPng] },
          { bin: "scrot", args: [tmpPng] },
        ]
      : [
          { bin: "scrot", args: [tmpPng] },
          { bin: "maim", args: [tmpPng] },
          { bin: "import", args: ["-window", "root", tmpPng] },
          { bin: "gnome-screenshot", args: ["-f", tmpPng] },
          { bin: "xfce4-screenshooter", args: ["-f", "-s", tmpPng] },
        ];

    const tried: string[] = [];
    try {
      for (const c of candidates) {
        const exe = findExecutableOnPath(c.bin, env.PATH);
        if (!exe) continue;
        tried.push(c.bin);
        const res = await spawnShell(exe, c.args, this.config.rootDir, env, 15_000);
        if (res.code === 0 && fs.existsSync(tmpPng) && fs.statSync(tmpPng).size > 0) {
          return fs.readFileSync(tmpPng);
        }
      }
      const installHint = isWayland
        ? "Install `grim` (wlroots) or `gnome-screenshot` (GNOME), or grant PipeWire screen access."
        : "Install `scrot`, `maim`, or `gnome-screenshot`.";
      throw new Error(
        tried.length > 0
          ? `Linux screen capture failed (tried: ${tried.join(", ")}). ${installHint}`
          : `No Linux screenshot CLI found on PATH. ${installHint}`,
      );
    } finally {
      try {
        if (fs.existsSync(tmpPng)) fs.unlinkSync(tmpPng);
      } catch {
        // ignore
      }
    }
  }

  private async _toolScreenshot(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    if (typeof args.save_path === "string" && args.save_path.trim().length > 0) {
      this._requireWritable();
    }
    const monitor = args.monitor === "primary" ? "primary" : "all";
    const maxDim = Math.min(3840, Math.max(320, Number(args.max_width ?? this.config.maxImageDim) || this.config.maxImageDim));
    const raw = await this.captureScreenBytes(monitor, maxDim);
    const resized = resizeImageIfPossible(raw, "image/png", maxDim, this.config.jpegQuality);

    let savedMsg = "";
    if (args.save_path) {
      const savePath = this.resolvePath(String(args.save_path), ctx.cwd);
      const saveDir = path.dirname(savePath);
      if (saveDir && !fs.existsSync(saveDir)) {
        fs.mkdirSync(saveDir, { recursive: true });
      }
      fs.writeFileSync(savePath, resized.data);
      savedMsg = ` (saved to ${savePath})`;
    }

    return {
      content: [
        { type: "text", text: `Screenshot captured (${resized.info})${savedMsg}.` },
        {
          type: "image",
          data: resized.data.toString("base64"),
          mimeType: resized.mimeType,
        },
      ],
    };
  }
}
