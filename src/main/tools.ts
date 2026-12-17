import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Config } from "./config";
import { FlightRecorder } from "./flight_recorder";
import { SkillRegistry } from "./skills";

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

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

export interface ToolResult {
  isError?: boolean;
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
}

export interface ToolContext {
  workspaceEpoch: number;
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
        out += ".*";
        i += 1;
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
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf-8");
  fs.renameSync(tmp, targetPath);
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

function findExecutableOnPath(name: string): string | null {
  const pathEnv = process.env.PATH || "";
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

export function getWindowsEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  let rawPath = "";
  for (const [k, v] of Object.entries(baseEnv)) {
    if (k.toLowerCase() === "path") {
      if (v) rawPath = rawPath ? `${rawPath};${v}` : v;
    } else {
      env[k] = v;
    }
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
      // ignore
    }
  }
}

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
    let timedOut = false;
    let settled = false;

    const child = spawn(exe, args, {
      cwd,
      env,
      windowsHide: true,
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
      stdout += chunk.toString("utf-8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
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
          const outBuf = mimeType === "image/jpeg" ? target.toJPEG(jpegQuality) : target.toPNG();
          return {
            data: outBuf,
            mimeType,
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

  constructor(config: Config, skills: SkillRegistry, recorder?: FlightRecorder) {
    this.config = config;
    this.skills = skills;
    this.recorder = recorder;
  }

  public getSystemInstructions(): string {
    const mode = this.config.readOnly
      ? "READ-ONLY"
      : this.config.unrestricted
        ? `FULL PC (cwd: ${this.config.rootDir})`
        : `Jailed workspace: ${this.config.rootDir}`;
    return [
      `You are connected to Pi-MCP Mediator on Windows (${mode}, security=${this.config.securityMode}).`,
      "IMPORTANT: Before calling any other tool (`read`, `find`, `grep`, `write`, `edit`, `bash`, `screenshot`), you MUST call `establish` first to receive Antigravity global instructions and registered `/skill` commands.",
      "Prefer CLI workflows via `bash` guided by `skill(name)` over slow sequential tool loops.",
    ].join("\n");
  }

  public listTools(): Array<Record<string, unknown>> {
    const tools: Array<Record<string, unknown>> = [
      {
        name: "establish",
        description:
          "Initialize the Pi-MCP session. MUST be called first before any other tool; returns global Antigravity directives, workspace context, active security mode, and registered `/skill` CLI commands.",
        annotations: {
          title: "Establish Session & Load AGY Context",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {},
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
              description: "Skill name (with or without leading '/', e.g. 'web-xray' or '/cheat-engine').",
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
          "Read a file or list a directory. For text files, returns numbered lines (supports offset/limit). For image files (.png, .jpg, .jpeg, .webp, .gif), returns the image directly.",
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
          "Capture a screenshot of the desktop screen and return it as an image. Optionally saves a copy to a file path.",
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
            "Make a surgical edit to an existing file by replacing an exact text block (`oldText`) with `newText`. Fails if `oldText` is not found or matches multiple locations.",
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
                description: "Exact text to find and replace (must match uniquely).",
              },
              newText: {
                type: "string",
                description: "Replacement text.",
              },
            },
            required: ["path", "oldText", "newText"],
          },
        },
        {
          name: "bash",
          description:
            "Execute shell command(s) on the local Windows PC (smart routing across UTF-8 PowerShell .ps1, cmd.exe, and Git Bash). Supports running multiple `commands` in parallel.",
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
                enum: ["auto", "powershell", "cmd", "bash"],
                description: "Target shell (default: 'auto').",
              },
              cwd: {
                type: "string",
                description: "Optional working directory (defaults to workspace root).",
              },
              timeout: {
                type: "integer",
                description: `Timeout in seconds per command (default: ${this.config.defaultBashTimeout}, max: 300).`,
                minimum: 1,
                maximum: 300,
              },
            },
          },
        },
      );
    }

    tools.push({
      name: "parallel",
      description:
        "Execute multiple independent tool calls concurrently in one turn (`read`, `find`, `grep`, `skill`, `bash`, `write`, `edit`, `screenshot`). Every child call obeys the active security mode.",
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
    });

    return tools;
  }

  public resolvePath(rawPath: string): string {
    const expanded = rawPath.startsWith("~")
      ? path.join(os.homedir(), rawPath.slice(1))
      : rawPath;
    const candidate = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(this.config.rootDir, expanded);

    if (!this.config.unrestricted) {
      const rootResolved = path.resolve(this.config.rootDir);
      const cmpCand = process.platform === "win32" ? candidate.toLowerCase() : candidate;
      const cmpRoot = process.platform === "win32" ? rootResolved.toLowerCase() : rootResolved;
      if (cmpCand !== cmpRoot && !cmpCand.startsWith(cmpRoot + path.sep)) {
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
    try {
      switch (name) {
        case "establish":
          return this._toolEstablish(ctx);
        case "skill":
          return this._toolSkill(args);
        case "read":
          return this._toolRead(args);
        case "find":
          return this._toolFind(args);
        case "grep":
          return this._toolGrep(args);
        case "write":
          this._requireWritable();
          return this._toolWrite(args);
        case "edit":
          this._requireWritable();
          return this._toolEdit(args);
        case "bash":
          this._requireWritable();
          return await this._toolBash(args);
        case "screenshot":
          return await this._toolScreenshot(args);
        default:
          return {
            isError: true,
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
          };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: "text", text: `Error in \`${name}\`: ${msg}` }],
      };
    }
  }

  private _requireWritable(): void {
    if (this.config.readOnly) {
      throw new Error("Pi-MCP is running in read-only mode.");
    }
  }

  private _toolEstablish(ctx: ToolContext): ToolResult {
    this.skills.refresh(this.config.rootDir, this.config.includeGlobalAgentsSkills);
    const payload = this.skills.buildEstablishPayload({
      workspaceRoot: this.config.rootDir,
      securityMode: this.config.securityMode,
      unrestricted: this.config.unrestricted,
      workspaceEpoch: ctx.workspaceEpoch,
    });
    return { content: [{ type: "text", text: payload }] };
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

  private _toolRead(args: Record<string, unknown>): ToolResult {
    const target = this.resolvePath(String(args.path ?? ""));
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

    const offset = Math.max(1, Number(args.offset ?? 1) || 1);
    const limit = Math.max(1, Number(args.limit ?? this.config.maxReadLines) || this.config.maxReadLines);
    const text = fs.readFileSync(target, "utf-8");
    const lines = text.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "" && text.endsWith("\n")) {
      lines.pop();
    }
    const total = lines.length;
    const startIdx = offset - 1;
    const endIdx = Math.min(total, startIdx + limit);
    const selected = lines.slice(startIdx, endIdx);
    let body = selected.map((line, i) => `${startIdx + i + 1}: ${line}`).join("\n");

    let truncated = false;
    if (Buffer.byteLength(body, "utf-8") > this.config.maxOutputBytes) {
      body = Buffer.from(body, "utf-8")
        .subarray(0, this.config.maxOutputBytes)
        .toString("utf-8");
      truncated = true;
    }

    const footer =
      endIdx < total || truncated
        ? `\n\n[Showing lines ${offset}-${endIdx} of ${total}. Use offset=${endIdx + 1} to continue reading.]`
        : "";
    return { content: [{ type: "text", text: `${body}${footer}` }] };
  }

  private _toolFind(args: Record<string, unknown>): ToolResult {
    const base = args.path ? this.resolvePath(String(args.path)) : this.config.rootDir;
    if (!fs.existsSync(base)) throw new Error(`Path not found: ${base}`);
    if (!fs.statSync(base).isDirectory()) throw new Error(`Not a directory: ${base}`);

    const pattern = String(args.pattern || "*");
    const maxResults = Math.min(1000, Math.max(1, Number(args.max_results ?? 200) || 200));
    const regex = globToRegex(pattern, process.platform === "win32");

    const matches: string[] = [];
    let truncated = false;

    const walk = (dir: string) => {
      if (truncated) return;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      const files: string[] = [];
      const subdirs: string[] = [];
      for (const e of entries) {
        if (e.isDirectory()) {
          if (!DEFAULT_SKIP_DIRS.has(e.name)) {
            subdirs.push(path.join(dir, e.name));
          }
        } else if (e.isFile()) {
          files.push(path.join(dir, e.name));
        }
      }
      for (const f of files) {
        const rel = path.relative(base, f).replace(/\\/g, "/");
        const name = path.basename(f);
        if (regex.test(name) || regex.test(rel)) {
          matches.push(rel);
          if (matches.length >= maxResults) {
            truncated = true;
            return;
          }
        }
      }
      for (const d of subdirs) {
        walk(d);
        if (truncated) return;
      }
    };

    walk(base);
    if (matches.length === 0) {
      return { content: [{ type: "text", text: `No files matching '${pattern}' in ${base}.` }] };
    }
    const note = truncated
      ? `\n\n[Stopped at ${maxResults} matches; narrow \`pattern\` or \`path\` for more.]`
      : "";
    return {
      content: [
        { type: "text", text: `Matches in ${base} (${matches.length}):\n${matches.join("\n")}${note}` },
      ],
    };
  }

  private _toolGrep(args: Record<string, unknown>): ToolResult {
    const rawPattern = String(args.pattern ?? "");
    if (!rawPattern) throw new Error("`pattern` must not be empty.");
    const flags = args.case_sensitive ? "" : "i";
    let regex: RegExp;
    try {
      regex = new RegExp(rawPattern, flags);
    } catch (err: unknown) {
      throw new Error(`Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`);
    }

    const target = args.path ? this.resolvePath(String(args.path)) : this.config.rootDir;
    if (!fs.existsSync(target)) throw new Error(`Path not found: ${target}`);

    const fileGlob = String(args.glob || "");
    const globRx = fileGlob ? globToRegex(fileGlob, process.platform === "win32") : null;
    const maxResults = Math.min(500, Math.max(1, Number(args.max_results ?? 100) || 100));

    const stat = fs.statSync(target);
    const files: string[] = [];
    if (stat.isFile()) {
      files.push(target);
    } else {
      const walk = (dir: string) => {
        let entries: fs.Dirent[] = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        } catch {
          return;
        }
        for (const e of entries) {
          if (e.isDirectory()) {
            if (!DEFAULT_SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name));
          } else if (e.isFile()) {
            if (!globRx || globRx.test(e.name)) {
              files.push(path.join(dir, e.name));
            }
          }
        }
      };
      walk(target);
    }

    const hits: string[] = [];
    let truncated = false;
    const baseForRel = stat.isFile() ? path.dirname(target) : target;

    for (const fpath of files) {
      try {
        const fstat = fs.statSync(fpath);
        if (fstat.size > MAX_GREP_FILE_BYTES) continue;
        const buf = fs.readFileSync(fpath);
        if (isBinaryBuffer(buf)) continue;
        const rel = path.relative(baseForRel, fpath).replace(/\\/g, "/");
        const lines = buf.toString("utf-8").split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          if (regex.test(lines[i])) {
            let clean = lines[i];
            if (clean.length > 300) clean = `${clean.slice(0, 297)}...`;
            hits.push(`${rel}:${i + 1}: ${clean}`);
            if (hits.length >= maxResults) {
              truncated = true;
              break;
            }
          }
        }
      } catch {
        // skip unreadable files
      }
      if (truncated) break;
    }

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

  private _toolWrite(args: Record<string, unknown>): ToolResult {
    const target = this.resolvePath(String(args.path ?? ""));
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

  private _toolEdit(args: Record<string, unknown>): ToolResult {
    const target = this.resolvePath(String(args.path ?? ""));
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error(`File not found: ${target}`);
    }
    const oldText = String(args.oldText ?? "");
    const newText = String(args.newText ?? "");
    if (!oldText) throw new Error("`oldText` must not be empty.");

    const original = fs.readFileSync(target, "utf-8");
    let effectiveOld = oldText;
    let effectiveNew = newText;

    let count = original.split(effectiveOld).length - 1;
    if (count === 0 && original.includes("\r\n") && !oldText.includes("\r\n")) {
      effectiveOld = oldText.replace(/\n/g, "\r\n");
      effectiveNew = newText.replace(/\n/g, "\r\n");
      count = original.split(effectiveOld).length - 1;
    }

    if (count === 0) {
      throw new Error(`\`oldText\` not found in ${target}. Read the file first to copy exact lines.`);
    }
    if (count > 1) {
      throw new Error(
        `\`oldText\` matched ${count} locations in ${target}. Include more surrounding context to make it unique.`,
      );
    }

    const updated = original.replace(effectiveOld, effectiveNew);
    atomicWriteText(target, updated);
    const diff = computeSimpleUnifiedDiff(original, updated, path.basename(target));
    return {
      content: [{ type: "text", text: `Edited ${target}:\n\`\`\`diff\n${diff}\n\`\`\`` }],
    };
  }

  private async _runPowerShellFile(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ): Promise<ExecResult> {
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
    try {
      return await spawnShell(
        psExe,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tmpPs1],
        cwd,
        env,
        timeoutMs,
      );
    } finally {
      try {
        if (fs.existsSync(tmpPs1)) fs.unlinkSync(tmpPs1);
      } catch {
        // ignore cleanup error
      }
    }
  }

  private async _runCmdFile(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ): Promise<ExecResult> {
    const cmdExe = findWindowsCmd();
    const tmpCmd = path.join(
      os.tmpdir(),
      `pi_mcp_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.cmd`,
    );
    const wrapped = `@echo off\r\nchcp 65001 >nul\r\n${command}\r\n`;
    fs.writeFileSync(tmpCmd, wrapped, "utf-8");
    try {
      return await spawnShell(cmdExe, ["/d", "/c", tmpCmd], cwd, env, timeoutMs);
    } finally {
      try {
        if (fs.existsSync(tmpCmd)) fs.unlinkSync(tmpCmd);
      } catch {
        // ignore cleanup error
      }
    }
  }

  private _detectShellRoute(command: string, requestedShell: string): "powershell" | "cmd" | "bash" {
    if (requestedShell === "powershell" || requestedShell === "cmd" || requestedShell === "bash") {
      return requestedShell;
    }
    const hasPsSyntax =
      /\$[A-Za-z_][A-Za-z0-9_]*\s*=|\b(?:Get|Set|New|Remove|Select|Where|ForEach|Write|Invoke|Start|Stop)-[A-Za-z]+\b/i.test(
        command,
      );
    if (hasPsSyntax) {
      return "powershell";
    }
    const hasPosixSignals =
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
      usedShell = "sh";
      res = await spawnShell("/bin/sh", ["-c", command], cwd, env, timeoutMs);
    } else {
      const primaryRoute = this._detectShellRoute(command, requestedShell);
      usedShell = primaryRoute;

      if (primaryRoute === "bash") {
        const bashExe = findWindowsBash();
        if (bashExe) {
          res = await spawnShell(bashExe, ["-c", command], cwd, env, timeoutMs);
        } else {
          usedShell = "powershell";
          res = await this._runPowerShellFile(command, cwd, env, timeoutMs);
        }
      } else if (primaryRoute === "cmd") {
        res = await this._runCmdFile(command, cwd, env, timeoutMs);
      } else {
        res = await this._runPowerShellFile(command, cwd, env, timeoutMs);
      }

      if (requestedShell === "auto" && !res.timedOut && res.code !== 0) {
        const needsFallback =
          primaryRoute === "powershell" &&
          (res.stderr.includes("is not a valid statement separator") ||
            res.stderr.includes("ParserError") ||
            res.stderr.includes("ParameterBindingException") ||
            res.stderr.includes("NamedParameterNotFound") ||
            res.stderr.includes("CommandNotFoundException") ||
            res.stderr.includes("UnexpectedToken"));

        if (needsFallback) {
          const bashExe = findWindowsBash();
          const preferBash =
            /\b(ls|head|tail|wc|grep|awk|sed|cat|cut|xargs)\b/.test(command) && Boolean(bashExe);

          if (preferBash && bashExe) {
            const remBash = Math.max(1000, timeoutMs - (Date.now() - started));
            const bRes = await spawnShell(bashExe, ["-c", command], cwd, env, remBash);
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
              const bRes = await spawnShell(bashExe, ["-c", command], cwd, env, remBash);
              if (bRes.code === 0) {
                res = bRes;
                usedShell = "bash";
              }
            }
          }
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

  private async _toolBash(args: Record<string, unknown>): Promise<ToolResult> {
    const cwd = args.cwd ? this.resolvePath(String(args.cwd)) : this.config.rootDir;
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`Working directory not found: ${cwd}`);
    }
    const timeoutSec = Math.min(
      300,
      Math.max(1, Number(args.timeout ?? this.config.defaultBashTimeout) || this.config.defaultBashTimeout),
    );
    const requestedShell = String(args.shell || "auto");
    const env = process.platform === "win32" ? getWindowsEnv() : { ...process.env };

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
      return {
        isError: anyErr,
        content: [{ type: "text", text: results.map((r) => r.block).join("\n\n---\n\n") }],
      };
    }

    const command = String(args.command ?? "");
    if (!command.trim()) {
      throw new Error("Either `command` or `commands` is required.");
    }
    const { res, elapsedSec, usedShell } = await this._executeSingleShellCommand(
      command,
      cwd,
      env,
      timeoutSec,
      requestedShell,
    );
    const formatted = this._formatSingleExecOutput(res, elapsedSec, cwd, timeoutSec, usedShell);
    return {
      isError: formatted.isError,
      content: [{ type: "text", text: formatted.text }],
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

  private async _toolScreenshot(args: Record<string, unknown>): Promise<ToolResult> {
    const monitor = args.monitor === "primary" ? "primary" : "all";
    const maxDim = Math.min(3840, Math.max(320, Number(args.max_width ?? this.config.maxImageDim) || this.config.maxImageDim));
    const raw = await this.captureScreenBytes(monitor, maxDim);
    const resized = resizeImageIfPossible(raw, "image/png", maxDim, this.config.jpegQuality);

    let savedMsg = "";
    if (args.save_path) {
      const savePath = this.resolvePath(String(args.save_path));
      fs.mkdirSync(path.dirname(savePath), { recursive: true });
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
