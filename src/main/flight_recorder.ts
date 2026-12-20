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
const MAX_BOUNDARY_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_BOUNDARY_ARCHIVES = 3;
const MAX_INLINE_BYTES = 1024 * 1024; // 1 MB blob spill threshold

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
    // Auto-prune Tier 2 trace on clean startup
    try {
      fs.writeFileSync(this.tier2File, "", "utf-8");
    } catch {
      // non-fatal
    }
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
    const serializedRaw = safeStringify(rawPayload);
    if (Buffer.byteLength(serializedRaw, "utf-8") > MAX_INLINE_BYTES) {
      this.blobCounter += 1;
      const blobName = `blob_${this.pid}_${Date.now()}_${this.blobCounter}.bin`;
      const blobPath = path.join(this.logsDir, blobName);
      try {
        fs.writeFileSync(blobPath, serializedRaw, "utf-8");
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
    const line = `${safeStringify(record)}\n`;
    try {
      this._rotateBoundaryIfNeeded();
      fs.appendFileSync(this.tier1File, line, "utf-8");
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
    let serialized = safeStringify(record);
    if (Buffer.byteLength(serialized, "utf-8") > MAX_INLINE_BYTES) {
      this.blobCounter += 1;
      const blobPath = path.join(
        this.logsDir,
        `blob_${this.pid}_${Date.now()}_${this.blobCounter}.bin`,
      );
      try {
        fs.writeFileSync(blobPath, serialized, "utf-8");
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
    fs.appendFile(this.tier2File, line, "utf-8", () => undefined);
  }

  public lockCrashScene(source: string, error: unknown): string {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const crashPath = path.join(this.logsDir, `trace_crash_${this.pid}_${ts}.log`);
    const fatalMeta = safeStringify({
      timestamp: new Date().toISOString(),
      crashSource: source,
      error:
        error instanceof Error
          ? { name: error.name, message: error.message, stack: error.stack }
          : String(error),
    });
    const content = `${this.ringBuffer.join("")}--- FATAL CRASH ---\n${fatalMeta}\n`;
    try {
      fs.writeFileSync(crashPath, content, "utf-8");
      this._pruneOldCrashFiles();
    } catch {
      // ignore disk failure on crash
    }
    return crashPath;
  }

  private _rotateBoundaryIfNeeded(): void {
    try {
      if (!fs.existsSync(this.tier1File)) return;
      const size = fs.statSync(this.tier1File).size;
      if (size < MAX_BOUNDARY_BYTES) return;
      for (let i = MAX_BOUNDARY_ARCHIVES - 1; i >= 1; i -= 1) {
        const src = `${this.tier1File}.${i}`;
        const dst = `${this.tier1File}.${i + 1}`;
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      }
      fs.renameSync(this.tier1File, `${this.tier1File}.1`);
    } catch {
      // ignore rotation errors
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
