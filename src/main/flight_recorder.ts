import fs from "node:fs";
import path from "node:path";

export interface BoundaryRecord {
  timestamp: string;
  tier: 1;
  pid: number;
  chokePoint: string;
  rawPayload: unknown;
}

export interface TraceRecord {
  timestamp: string;
  tier: 2;
  pid: number;
  fn: string;
  args: unknown[];
  returnValue?: unknown;
  error?: unknown;
}

const MAX_RING_BUFFER = 10_000;
const MAX_CRASH_FILES = 5;
const MAX_BLOBS = 20;
const MAX_BOUNDARY_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_BOUNDARY_ARCHIVES = 3;
const MAX_INLINE_BYTES = 1024 * 1024; // 1 MB blob spill threshold
const SECURE_FILE_MODE = 0o600;

export function redactSecrets(input: string): string {
  return input
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\bpimcp_[A-Za-z0-9\-_]+/gi, "pimcp_[REDACTED]")
    .replace(/(\bAuthorization\s*:\s*)[^\r\n"',}]+/gi, "$1[REDACTED]")
    .replace(
      /(\b[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)\s*=\s*)[^\s"',;]+/gi,
      "$1[REDACTED]",
    );
}

export function safeStringify(data: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(data, (_key, value: unknown) => {
      if (typeof value === "bigint") return `${value.toString()}n`;
      if (typeof value === "object" && value !== null) {
        if (seen.has(value)) return "[Circular]";
        seen.add(value);
      }
      return value;
    });
  } catch {
    return JSON.stringify({ serializationFallback: String(data) });
  }
}

export class FlightRecorder {
  public readonly logsDir: string;
  public readonly tier1File: string;
  public readonly tier2File: string;
  private readonly pid = process.pid;
  private readonly ringBuffer: string[] = [];
  private hooksInstalled = false;
  private blobCounter = 0;

  constructor(logsDir: string) {
    this.logsDir = path.resolve(logsDir);
    fs.mkdirSync(this.logsDir, { recursive: true });
    this.tier1File = path.join(this.logsDir, `boundary_${this.pid}.log`);
    this.tier2File = path.join(this.logsDir, `trace_${this.pid}.log`);
    // Auto-prune Tier 2 trace and stale logs/blobs on clean startup
    try {
      fs.writeFileSync(this.tier2File, "", { encoding: "utf-8", mode: SECURE_FILE_MODE });
    } catch {
      // non-fatal
    }
    this._pruneStalePidLogs();
    this._pruneOldBlobs();
  }

  public installCrashHooks(onFatalExit = false): void {
    if (this.hooksInstalled) return;
    this.hooksInstalled = true;

    process.on("uncaughtException", (error: Error) => {
      this.lockCrashScene("uncaughtException", error);
      if (onFatalExit) process.exit(1);
    });

    process.on("unhandledRejection", (reason: unknown) => {
      this.lockCrashScene("unhandledRejection", reason);
      if (onFatalExit) process.exit(1);
    });
  }

  public boundary(chokePoint: string, rawPayload: unknown): void {
    let payloadToStore = rawPayload;
    const serializedRaw = redactSecrets(safeStringify(rawPayload));
    if (Buffer.byteLength(serializedRaw, "utf-8") > MAX_INLINE_BYTES) {
      this.blobCounter += 1;
      const blobName = `blob_${this.pid}_${Date.now()}_${this.blobCounter}.bin`;
      const blobPath = path.join(this.logsDir, blobName);
      try {
        fs.writeFileSync(blobPath, serializedRaw, { encoding: "utf-8", mode: SECURE_FILE_MODE });
        this._pruneOldBlobs();
        payloadToStore = {
          spilledToBlob: blobPath,
          byteLength: Buffer.byteLength(serializedRaw, "utf-8"),
        };
      } catch {
        payloadToStore = {
          truncatedPreview: serializedRaw.slice(0, 4096),
          byteLength: Buffer.byteLength(serializedRaw, "utf-8"),
        };
      }
    }

    const record: BoundaryRecord = {
      timestamp: new Date().toISOString(),
      tier: 1,
      pid: this.pid,
      chokePoint,
      rawPayload: payloadToStore,
    };
    const line = `${redactSecrets(safeStringify(record))}\n`;
    try {
      this._rotateFileIfNeeded(this.tier1File);
      fs.appendFileSync(this.tier1File, line, { encoding: "utf-8", mode: SECURE_FILE_MODE });
    } catch {
      // avoid throwing out-of-band
    }
  }

  public trace(fn: string, args: unknown[], returnValue?: unknown, error?: unknown): void {
    const formattedErr =
      error instanceof Error
        ? { name: error.name, message: error.message, stack: error.stack }
        : error;
    const record: TraceRecord = {
      timestamp: new Date().toISOString(),
      tier: 2,
      pid: this.pid,
      fn,
      args,
      returnValue,
      error: formattedErr,
    };
    let serialized = redactSecrets(safeStringify(record));
    if (Buffer.byteLength(serialized, "utf-8") > MAX_INLINE_BYTES) {
      this.blobCounter += 1;
      const blobPath = path.join(
        this.logsDir,
        `blob_${this.pid}_${Date.now()}_${this.blobCounter}.bin`,
      );
      try {
        fs.writeFileSync(blobPath, serialized, { encoding: "utf-8", mode: SECURE_FILE_MODE });
        this._pruneOldBlobs();
        serialized = safeStringify({
          timestamp: record.timestamp,
          tier: 2,
          pid: this.pid,
          fn,
          spilledToBlob: blobPath,
        });
      } catch {
        serialized = safeStringify({
          timestamp: record.timestamp,
          tier: 2,
          pid: this.pid,
          fn,
          truncated: true,
        });
      }
    }
    const line = `${serialized}\n`;
    this.ringBuffer.push(line);
    if (this.ringBuffer.length > MAX_RING_BUFFER) {
      this.ringBuffer.shift();
    }
    this._rotateFileIfNeeded(this.tier2File);
    fs.appendFile(this.tier2File, line, { encoding: "utf-8", mode: SECURE_FILE_MODE }, () => undefined);
  }

  public lockCrashScene(source: string, error: unknown): string {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const crashPath = path.join(this.logsDir, `trace_crash_${this.pid}_${ts}.log`);
    const fatalMeta = redactSecrets(
      safeStringify({
        timestamp: new Date().toISOString(),
        crashSource: source,
        error:
          error instanceof Error
            ? { name: error.name, message: error.message, stack: error.stack }
            : String(error),
      }),
    );
    const content = `${this.ringBuffer.join("")}--- FATAL CRASH ---\n${fatalMeta}\n`;
    try {
      fs.writeFileSync(crashPath, content, { encoding: "utf-8", mode: SECURE_FILE_MODE });
      this._pruneOldCrashFiles();
    } catch {
      // ignore disk failure on crash
    }
    return crashPath;
  }

  private _rotateFileIfNeeded(filePath: string): void {
    try {
      if (!fs.existsSync(filePath)) return;
      const size = fs.statSync(filePath).size;
      if (size < MAX_BOUNDARY_BYTES) return;
      for (let i = MAX_BOUNDARY_ARCHIVES - 1; i >= 1; i -= 1) {
        const src = `${filePath}.${i}`;
        const dst = `${filePath}.${i + 1}`;
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      }
      fs.renameSync(filePath, `${filePath}.1`);
    } catch {
      // ignore rotation errors
    }
  }

  private _pruneOldBlobs(): void {
    try {
      const files = fs
        .readdirSync(this.logsDir)
        .filter((f) => f.startsWith("blob_") && f.endsWith(".bin"))
        .map((f) => {
          const full = path.join(this.logsDir, f);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (let i = MAX_BLOBS; i < files.length; i += 1) {
        fs.unlinkSync(files[i].full);
      }
    } catch {
      // ignore prune error
    }
  }

  private _pruneStalePidLogs(): void {
    try {
      const currentBoundaryPrefix = `boundary_${this.pid}.log`;
      const currentTracePrefix = `trace_${this.pid}.log`;
      for (const f of fs.readdirSync(this.logsDir)) {
        const isBoundary = f.startsWith("boundary_") && f.includes(".log");
        const isTrace = f.startsWith("trace_") && !f.startsWith("trace_crash_") && f.includes(".log");
        if (!isBoundary && !isTrace) continue;
        if (f.startsWith(currentBoundaryPrefix) || f.startsWith(currentTracePrefix)) continue;
        try {
          fs.unlinkSync(path.join(this.logsDir, f));
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore prune error
    }
  }

  private _pruneOldCrashFiles(): void {
    try {
      const files = fs
        .readdirSync(this.logsDir)
        .filter((f) => f.startsWith("trace_crash_") && f.endsWith(".log"))
        .map((f) => {
          const full = path.join(this.logsDir, f);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (let i = MAX_CRASH_FILES; i < files.length; i += 1) {
        fs.unlinkSync(files[i].full);
      }
    } catch {
      // ignore prune error
    }
  }
}
