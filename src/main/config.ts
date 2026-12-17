import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SecurityMode, ThemeMode } from "../shared/types";

export interface MediatorConfigOptions {
  host?: string;
  port?: number;
  rootDir?: string;
  dataDir?: string;
  publicUrl?: string;
  authMode?: "oauth" | "bearer" | "none";
  unrestricted?: boolean;
  readOnly?: boolean;
  securityMode?: SecurityMode;
  includeGlobalAgentsSkills?: boolean;
  autoStartFunnel?: boolean;
  theme?: ThemeMode;
}

interface StoredCredentials {
  client_id?: string;
  client_secret?: string;
  admin_password?: string;
  bearer_token?: string;
}

interface StoredPrefs {
  rootDir?: string;
  recentWorkspaces?: string[];
  securityMode?: SecurityMode;
  unrestricted?: boolean;
  includeGlobalAgentsSkills?: boolean;
  autoStartFunnel?: boolean;
  theme?: ThemeMode;
}

function tokenHex(bytes: number): string {
  return crypto.randomBytes(bytes).toString("hex");
}

function tokenUrlSafe(bytes: number): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export class Config {
  public host: string;
  public port: number;
  public rootDir: string;
  public dataDir: string;
  public publicUrl: string;
  public authMode: "oauth" | "bearer" | "none";
  public unrestricted: boolean;
  public readOnly: boolean;
  public securityMode: SecurityMode;
  public includeGlobalAgentsSkills: boolean;
  public autoStartFunnel: boolean;
  public theme: ThemeMode;
  public recentWorkspaces: string[] = [];

  public maxOutputBytes = 40_000;
  public maxReadLines = 1000;
  public defaultBashTimeout = 60;
  public maxImageDim = 1280;
  public jpegQuality = 82;

  public clientId = "";
  public clientSecret = "";
  public adminPassword = "";
  public bearerToken = "";

  private readonly _persistPrefs: boolean;

  constructor(opts: MediatorConfigOptions = {}, persistPrefs = true) {
    this._persistPrefs = persistPrefs;
    this.host = opts.host ?? "127.0.0.1";
    this.port = opts.port ?? 3847;
    this.dataDir = path.resolve(
      opts.dataDir ?? (process.env.PI_MCP_DATA_DIR || path.join(os.homedir(), ".pi-mcp")),
    );
    fs.mkdirSync(this.dataDir, { recursive: true });

    const prefs = this._loadPrefs();
    const initialRoot = opts.rootDir ?? prefs.rootDir ?? process.cwd();
    this.rootDir = this._normalizeExistingDir(initialRoot);

    this.publicUrl = opts.publicUrl ?? "";
    this.authMode = opts.authMode ?? "oauth";
    this.unrestricted = opts.unrestricted ?? prefs.unrestricted ?? false;
    this.readOnly = opts.readOnly ?? false;
    this.securityMode = opts.securityMode ?? prefs.securityMode ?? "turbo-guarded";
    this.includeGlobalAgentsSkills =
      opts.includeGlobalAgentsSkills ?? prefs.includeGlobalAgentsSkills ?? false;
    this.autoStartFunnel = opts.autoStartFunnel ?? prefs.autoStartFunnel ?? true;
    this.theme = opts.theme ?? prefs.theme ?? "system";

    const existingRecent = Array.isArray(prefs.recentWorkspaces) ? prefs.recentWorkspaces : [];
    this.recentWorkspaces = this._dedupeRecent([this.rootDir, ...existingRecent]);

    this._loadOrInitCredentials();
    if (this._persistPrefs) {
      this._savePrefs();
    }
  }

  get configPath(): string {
    return path.join(this.dataDir, "config.json");
  }

  get statePath(): string {
    return path.join(this.dataDir, "oauth_state.json");
  }

  get prefsPath(): string {
    return path.join(this.dataDir, "mediator_prefs.json");
  }

  private _normalizeExistingDir(candidate: string): string {
    try {
      const resolved = path.resolve(candidate);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        return resolved;
      }
    } catch {
      // ignore invalid path
    }
    const home = os.homedir();
    return fs.existsSync(home) ? home : process.cwd();
  }

  private _dedupeRecent(items: string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (!item) continue;
      try {
        const resolved = path.resolve(item);
        const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
        if (seen.has(key)) continue;
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          seen.add(key);
          out.push(resolved);
          if (out.length >= 8) break;
        }
      } catch {
        // ignore missing folders
      }
    }
    return out;
  }

  private _loadPrefs(): StoredPrefs {
    if (!fs.existsSync(this.prefsPath)) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.prefsPath, "utf-8")) as StoredPrefs;
      return raw && typeof raw === "object" ? raw : {};
    } catch {
      return {};
    }
  }

  private _savePrefs(): void {
    if (!this._persistPrefs) return;
    const payload: StoredPrefs = {
      rootDir: this.rootDir,
      recentWorkspaces: this.recentWorkspaces,
      securityMode: this.securityMode,
      unrestricted: this.unrestricted,
      includeGlobalAgentsSkills: this.includeGlobalAgentsSkills,
      autoStartFunnel: this.autoStartFunnel,
      theme: this.theme,
    };
    atomicWriteJson(this.prefsPath, payload);
  }

  private _loadOrInitCredentials(): void {
    let saved: StoredCredentials = {};
    if (fs.existsSync(this.configPath)) {
      try {
        saved = JSON.parse(fs.readFileSync(this.configPath, "utf-8")) as StoredCredentials;
      } catch {
        saved = {};
      }
    }

    this.clientId =
      process.env.PI_MCP_CLIENT_ID ||
      saved.client_id ||
      `pi-mcp-${tokenHex(6)}`;
    this.clientSecret =
      process.env.PI_MCP_CLIENT_SECRET ||
      saved.client_secret ||
      tokenUrlSafe(24);
    this.adminPassword =
      process.env.PI_MCP_ADMIN_PASSWORD ||
      saved.admin_password ||
      tokenUrlSafe(12);
    this.bearerToken =
      process.env.PI_MCP_BEARER_TOKEN ||
      saved.bearer_token ||
      tokenUrlSafe(32);

    const newData = {
      client_id: this.clientId,
      client_secret: this.clientSecret,
      admin_password: this.adminPassword,
      bearer_token: this.bearerToken,
    };

    if (
      saved.client_id !== newData.client_id ||
      saved.client_secret !== newData.client_secret ||
      saved.admin_password !== newData.admin_password ||
      saved.bearer_token !== newData.bearer_token
    ) {
      atomicWriteJson(this.configPath, newData);
    }
  }

  public setRootDir(newDir: string): string {
    const resolved = path.resolve(newDir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Folder does not exist: ${resolved}`);
    }
    this.rootDir = resolved;
    this.recentWorkspaces = this._dedupeRecent([resolved, ...this.recentWorkspaces]);
    this._savePrefs();
    return resolved;
  }

  public setSecurityMode(mode: SecurityMode): void {
    this.securityMode = mode;
    this._savePrefs();
  }

  public setUnrestricted(unrestricted: boolean): void {
    this.unrestricted = unrestricted;
    this._savePrefs();
  }

  public setIncludeGlobalAgentsSkills(include: boolean): void {
    this.includeGlobalAgentsSkills = include;
    this._savePrefs();
  }

  public setAutoStartFunnel(autoStart: boolean): void {
    this.autoStartFunnel = autoStart;
    this._savePrefs();
  }

  public setTheme(theme: ThemeMode): void {
    this.theme = theme;
    this._savePrefs();
  }
}
