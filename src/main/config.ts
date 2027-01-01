import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DeviceRole,
  DeviceTransport,
  InstructionsConfig,
  SecurityMode,
  ThemeMode,
  TunnelProvider,
  UiStyle,
  UpdateChannel,
} from "../shared/types";

export interface SavedPairedDevice {
  id: string;
  name: string;
  url: string;
  os: string;
  transport: DeviceTransport;
  bearerToken: string;
}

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
  tunnelProvider?: TunnelProvider;
  ngrokAuthToken?: string;
  ngrokDomain?: string;
  theme?: ThemeMode;
  uiStyle?: UiStyle;
  role?: DeviceRole;
  tailnetAccessEnabled?: boolean;
  trustedControllerLogins?: string[];
  activeDeviceId?: string;
  persistLanShare?: boolean;
  cloudflareTransferEnabled?: boolean;
  tmpfilesTransferEnabled?: boolean;
  tmpfilesEncryptEnabled?: boolean;
  updateChannel?: UpdateChannel;
}

interface StoredCredentials {
  client_id?: string;
  client_secret?: string;
  admin_password?: string;
  bearer_token?: string;
  ngrok_auth_token?: string;
  device_id?: string;
  persistent_lan_token?: string;
  saved_devices?: SavedPairedDevice[];
}

interface StoredPrefs {
  rootDir?: string;
  recentWorkspaces?: string[];
  pinnedWorkspaces?: string[];
  rememberWorkspaceBoundary?: boolean;
  workspaceBoundaries?: Record<string, boolean>;
  mutedSkills?: string[];
  instructions?: Partial<InstructionsConfig>;
  securityMode?: SecurityMode;
  unrestricted?: boolean;
  includeGlobalAgentsSkills?: boolean;
  autoStartFunnel?: boolean;
  tunnelProvider?: TunnelProvider;
  ngrokDomain?: string;
  theme?: ThemeMode;
  uiStyle?: UiStyle;
  role?: DeviceRole;
  tailnetAccessEnabled?: boolean;
  trustedControllerLogins?: string[];
  activeDeviceId?: string;
  persistLanShare?: boolean;
  cloudflareTransferEnabled?: boolean;
  tmpfilesTransferEnabled?: boolean;
  tmpfilesEncryptEnabled?: boolean;
  updateChannel?: UpdateChannel;
}

function sanitizeDomain(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed
    .replace(/^https?:\/\//i, "")
    .split("/")[0]
    .trim()
    .toLowerCase();
}

function normPathKey(p: string): string {
  const abs = path.resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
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
  public tunnelProvider: TunnelProvider;
  public theme: ThemeMode;
  public uiStyle: UiStyle;
  public recentWorkspaces: string[] = [];
  public pinnedWorkspaces: string[] = [];
  public rememberWorkspaceBoundary = true;
  public workspaceBoundaries: Record<string, boolean> = {};
  public mutedSkills: string[] = [];
  public instructions: InstructionsConfig = {
    customHook: "",
    includeGlobalGeminiMd: true,
    includeWorkspaceAgentsMd: true,
    includeJournalSummary: true,
    customFiles: [],
  };

  public maxOutputBytes = 40_000;
  public maxReadLines = 800;
  public defaultBashTimeout = 60;
  public maxImageDim = 1280;
  public jpegQuality = 82;

  public clientId = "";
  public clientSecret = "";
  public adminPassword = "";
  public bearerToken = "";
  public ngrokAuthToken = "";
  public ngrokDomain = "";
  public deviceId = "";
  public role: DeviceRole = "node";
  public tailnetAccessEnabled = false;
  public trustedControllerLogins: string[] = [];
  public activeDeviceId = "local";
  public persistLanShare = false;
  public persistentLanToken = "";
  public savedDevices: SavedPairedDevice[] = [];
  public cloudflareTransferEnabled = false;
  public tmpfilesTransferEnabled = false;
  public tmpfilesEncryptEnabled = false;
  public mediaPublicUrl = "";
  public updateChannel: UpdateChannel = "experimental";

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
    const validProviders: TunnelProvider[] = ["auto", "ngrok", "cloudflare", "ssh", "tailscale", "local"];
    const candidateProvider = opts.tunnelProvider ?? prefs.tunnelProvider ?? "auto";
    this.tunnelProvider = validProviders.includes(candidateProvider) ? candidateProvider : "auto";
    this.ngrokDomain = sanitizeDomain(opts.ngrokDomain ?? process.env.NGROK_DOMAIN ?? prefs.ngrokDomain ?? "");
    this.theme = opts.theme ?? prefs.theme ?? "system";
    const validUiStyles: UiStyle[] = ["material", "swiss-cli", "powerline", "linux-tui"];
    const candidateUiStyle = opts.uiStyle ?? prefs.uiStyle ?? "material";
    this.uiStyle = validUiStyles.includes(candidateUiStyle) ? candidateUiStyle : "material";
    const candidateRole: DeviceRole =
      opts.role ??
      (process.env.PI_MCP_ROLE === "controller" || process.env.PI_MCP_ROLE === "node"
        ? process.env.PI_MCP_ROLE
        : prefs.role ?? "node");
    this.role = candidateRole === "controller" ? "controller" : "node";
    this.tailnetAccessEnabled = opts.tailnetAccessEnabled ?? prefs.tailnetAccessEnabled ?? false;
    this.trustedControllerLogins = Array.isArray(opts.trustedControllerLogins ?? prefs.trustedControllerLogins)
      ? Array.from(
          new Set(
            (opts.trustedControllerLogins ?? prefs.trustedControllerLogins ?? [])
              .map((s) => String(s).trim().toLowerCase())
              .filter(Boolean),
          ),
        )
      : [];
    this.activeDeviceId = String(opts.activeDeviceId ?? prefs.activeDeviceId ?? "local").trim() || "local";
    this.persistLanShare = opts.persistLanShare ?? prefs.persistLanShare ?? false;
    this.cloudflareTransferEnabled = opts.cloudflareTransferEnabled ?? prefs.cloudflareTransferEnabled ?? false;
    this.tmpfilesTransferEnabled = opts.tmpfilesTransferEnabled ?? prefs.tmpfilesTransferEnabled ?? false;
    this.tmpfilesEncryptEnabled = opts.tmpfilesEncryptEnabled ?? prefs.tmpfilesEncryptEnabled ?? false;
    this.updateChannel = (opts.updateChannel ?? prefs.updateChannel) === "stable" ? "stable" : "experimental";
    this.rememberWorkspaceBoundary = prefs.rememberWorkspaceBoundary ?? true;
    this.workspaceBoundaries =
      prefs.workspaceBoundaries && typeof prefs.workspaceBoundaries === "object"
        ? { ...prefs.workspaceBoundaries }
        : {};
    this.mutedSkills = Array.isArray(prefs.mutedSkills)
      ? Array.from(new Set(prefs.mutedSkills.map((s) => String(s).trim().toLowerCase()).filter(Boolean)))
      : [];

    const savedInstr = prefs.instructions && typeof prefs.instructions === "object" ? prefs.instructions : {};
    this.instructions = {
      customHook: typeof savedInstr.customHook === "string" ? savedInstr.customHook : "",
      includeGlobalGeminiMd: savedInstr.includeGlobalGeminiMd ?? true,
      includeWorkspaceAgentsMd: savedInstr.includeWorkspaceAgentsMd ?? true,
      includeJournalSummary: savedInstr.includeJournalSummary ?? true,
      customFiles: Array.isArray(savedInstr.customFiles)
        ? Array.from(new Set(savedInstr.customFiles.map((f) => path.resolve(String(f)))))
        : [],
    };

    const existingPinned = Array.isArray(prefs.pinnedWorkspaces) ? prefs.pinnedWorkspaces : [];
    this.pinnedWorkspaces = this._dedupeRecent(existingPinned, 12);
    const existingRecent = Array.isArray(prefs.recentWorkspaces) ? prefs.recentWorkspaces : [];
    this.recentWorkspaces = this._orderWorkspaces([this.rootDir, ...this.pinnedWorkspaces, ...existingRecent]);

    this._loadOrInitCredentials(opts.ngrokAuthToken);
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

  private _dedupeRecent(items: string[], maxCount = 12): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (!item) continue;
      try {
        const resolved = path.resolve(item);
        const key = normPathKey(resolved);
        if (seen.has(key)) continue;
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          seen.add(key);
          out.push(resolved);
          if (out.length >= maxCount) break;
        }
      } catch {
        // ignore missing folders
      }
    }
    return out;
  }

  private _orderWorkspaces(items: string[]): string[] {
    const deduped = this._dedupeRecent(items, 12);
    const pinnedSet = new Set(this.pinnedWorkspaces.map((p) => normPathKey(p)));
    const pinned: string[] = [];
    const regular: string[] = [];
    for (const d of deduped) {
      if (pinnedSet.has(normPathKey(d))) pinned.push(d);
      else regular.push(d);
    }
    return [...pinned, ...regular];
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
      pinnedWorkspaces: this.pinnedWorkspaces,
      rememberWorkspaceBoundary: this.rememberWorkspaceBoundary,
      workspaceBoundaries: this.workspaceBoundaries,
      mutedSkills: this.mutedSkills,
      instructions: this.instructions,
      securityMode: this.securityMode,
      unrestricted: this.unrestricted,
      includeGlobalAgentsSkills: this.includeGlobalAgentsSkills,
      autoStartFunnel: this.autoStartFunnel,
      tunnelProvider: this.tunnelProvider,
      ngrokDomain: this.ngrokDomain,
      theme: this.theme,
      uiStyle: this.uiStyle,
      role: this.role,
      tailnetAccessEnabled: this.tailnetAccessEnabled,
      trustedControllerLogins: this.trustedControllerLogins,
      activeDeviceId: this.activeDeviceId,
      persistLanShare: this.persistLanShare,
      cloudflareTransferEnabled: this.cloudflareTransferEnabled,
      tmpfilesTransferEnabled: this.tmpfilesTransferEnabled,
      tmpfilesEncryptEnabled: this.tmpfilesEncryptEnabled,
      updateChannel: this.updateChannel,
    };
    atomicWriteJson(this.prefsPath, payload);
  }

  private _saveCredentials(): void {
    const newData: StoredCredentials = {
      client_id: this.clientId,
      client_secret: this.clientSecret,
      admin_password: this.adminPassword,
      bearer_token: this.bearerToken,
      device_id: this.deviceId,
      ...(this.ngrokAuthToken ? { ngrok_auth_token: this.ngrokAuthToken } : {}),
      ...(this.persistentLanToken ? { persistent_lan_token: this.persistentLanToken } : {}),
      ...(this.savedDevices.length > 0 ? { saved_devices: this.savedDevices } : {}),
    };
    atomicWriteJson(this.configPath, newData);
  }

  private _loadOrInitCredentials(overrideNgrokToken?: string): void {
    let saved: StoredCredentials = {};
    if (fs.existsSync(this.configPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.configPath, "utf-8")) as unknown;
        saved = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as StoredCredentials) : {};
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
    this.deviceId =
      process.env.PI_MCP_DEVICE_ID ||
      saved.device_id ||
      `dev-${tokenHex(8)}`;
    this.ngrokAuthToken = (
      overrideNgrokToken ??
      (process.env.NGROK_AUTHTOKEN || saved.ngrok_auth_token || "")
    ).trim();
    this.persistentLanToken = typeof saved.persistent_lan_token === "string" ? saved.persistent_lan_token : "";
    this.savedDevices = Array.isArray(saved.saved_devices)
      ? saved.saved_devices.filter((d) => d && typeof d.id === "string" && typeof d.url === "string" && typeof d.bearerToken === "string")
      : [];

    if (
      saved.client_id !== this.clientId ||
      saved.client_secret !== this.clientSecret ||
      saved.admin_password !== this.adminPassword ||
      saved.bearer_token !== this.bearerToken ||
      saved.device_id !== this.deviceId ||
      (saved.ngrok_auth_token || "") !== this.ngrokAuthToken
    ) {
      this._saveCredentials();
    }
  }

  public setRootDir(newDir: string): string {
    const resolved = path.resolve(newDir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Folder does not exist: ${resolved}`);
    }
    this.rootDir = resolved;
    const key = normPathKey(resolved);
    if (this.rememberWorkspaceBoundary && typeof this.workspaceBoundaries[key] === "boolean") {
      this.unrestricted = this.workspaceBoundaries[key];
    }
    this.recentWorkspaces = this._orderWorkspaces([resolved, ...this.recentWorkspaces]);
    this._savePrefs();
    return resolved;
  }

  public removeRecentWorkspace(dir: string): void {
    const targetKey = normPathKey(dir);
    if (targetKey === normPathKey(this.rootDir)) return;
    this.recentWorkspaces = this.recentWorkspaces.filter((d) => normPathKey(d) !== targetKey);
    this.pinnedWorkspaces = this.pinnedWorkspaces.filter((d) => normPathKey(d) !== targetKey);
    this._savePrefs();
  }

  public togglePinWorkspace(dir: string): void {
    const resolved = path.resolve(dir);
    const targetKey = normPathKey(resolved);
    const exists = this.pinnedWorkspaces.some((d) => normPathKey(d) === targetKey);
    if (exists) {
      this.pinnedWorkspaces = this.pinnedWorkspaces.filter((d) => normPathKey(d) !== targetKey);
    } else {
      this.pinnedWorkspaces = this._dedupeRecent([resolved, ...this.pinnedWorkspaces], 12);
    }
    this.recentWorkspaces = this._orderWorkspaces([this.rootDir, ...this.pinnedWorkspaces, ...this.recentWorkspaces]);
    this._savePrefs();
  }

  public setRememberWorkspaceBoundary(remember: boolean): void {
    this.rememberWorkspaceBoundary = remember;
    if (remember) {
      this.workspaceBoundaries[normPathKey(this.rootDir)] = this.unrestricted;
    }
    this._savePrefs();
  }

  public setSecurityMode(mode: SecurityMode): void {
    this.securityMode = mode;
    this._savePrefs();
  }

  public setUnrestricted(unrestricted: boolean): void {
    this.unrestricted = unrestricted;
    if (this.rememberWorkspaceBoundary) {
      this.workspaceBoundaries[normPathKey(this.rootDir)] = unrestricted;
    }
    this._savePrefs();
  }

  public toggleMuteSkill(name: string): void {
    const key = name.trim().replace(/^\/+/, "").toLowerCase();
    if (!key) return;
    if (this.mutedSkills.includes(key)) {
      this.mutedSkills = this.mutedSkills.filter((s) => s !== key);
    } else {
      this.mutedSkills = [...this.mutedSkills, key].sort();
    }
    this._savePrefs();
  }

  public setCustomHook(text: string): void {
    this.instructions = { ...this.instructions, customHook: text };
    this._savePrefs();
  }

  public setDirectiveToggles(
    patch: Partial<
      Pick<
        InstructionsConfig,
        "includeGlobalGeminiMd" | "includeWorkspaceAgentsMd" | "includeJournalSummary"
      >
    >,
  ): void {
    this.instructions = {
      ...this.instructions,
      ...(typeof patch.includeGlobalGeminiMd === "boolean"
        ? { includeGlobalGeminiMd: patch.includeGlobalGeminiMd }
        : {}),
      ...(typeof patch.includeWorkspaceAgentsMd === "boolean"
        ? { includeWorkspaceAgentsMd: patch.includeWorkspaceAgentsMd }
        : {}),
      ...(typeof patch.includeJournalSummary === "boolean"
        ? { includeJournalSummary: patch.includeJournalSummary }
        : {}),
    };
    this._savePrefs();
  }

  public addInstructionFile(filePath: string): void {
    const resolved = path.resolve(filePath);
    const key = normPathKey(resolved);
    if (!this.instructions.customFiles.some((f) => normPathKey(f) === key)) {
      this.instructions = {
        ...this.instructions,
        customFiles: [...this.instructions.customFiles, resolved],
      };
      this._savePrefs();
    }
  }

  public removeInstructionFile(filePath: string): void {
    const key = normPathKey(filePath);
    this.instructions = {
      ...this.instructions,
      customFiles: this.instructions.customFiles.filter((f) => normPathKey(f) !== key),
    };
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

  public setTunnelProvider(provider: TunnelProvider): void {
    this.tunnelProvider = provider;
    this._savePrefs();
  }

  public setNgrokConfig(authToken: string, domain: string): void {
    this.ngrokAuthToken = authToken.trim();
    this.ngrokDomain = sanitizeDomain(domain);
    this._saveCredentials();
    this._savePrefs();
  }

  public setTheme(theme: ThemeMode): void {
    this.theme = theme;
    this._savePrefs();
  }

  public setUiStyle(style: UiStyle): void {
    this.uiStyle = style;
    this._savePrefs();
  }

  public setRole(role: DeviceRole): void {
    this.role = role === "controller" ? "controller" : "node";
    if (this.role === "controller") {
      this.tailnetAccessEnabled = false;
    } else {
      this.activeDeviceId = "local";
    }
    this._savePrefs();
  }

  public setTailnetAccessEnabled(enabled: boolean): void {
    this.tailnetAccessEnabled = this.role === "node" ? Boolean(enabled) : false;
    this._savePrefs();
  }

  public setActiveDeviceId(deviceId: string): void {
    this.activeDeviceId = this.role === "controller" ? String(deviceId || "local").trim() || "local" : "local";
    this._savePrefs();
  }

  public setPersistLanShare(enabled: boolean): void {
    this.persistLanShare = this.role === "node" ? Boolean(enabled) : false;
    if (this.persistLanShare && !this.persistentLanToken) {
      this.persistentLanToken = tokenUrlSafe(32);
    }
    this._saveCredentials();
    this._savePrefs();
  }

  public ensurePersistentLanToken(): string {
    if (!this.persistentLanToken) {
      this.persistentLanToken = tokenUrlSafe(32);
      this._saveCredentials();
    }
    return this.persistentLanToken;
  }

  public upsertSavedDevice(device: SavedPairedDevice): void {
    const idx = this.savedDevices.findIndex((d) => d.id === device.id);
    if (idx >= 0) {
      this.savedDevices[idx] = { ...device };
    } else {
      this.savedDevices.push({ ...device });
    }
    this._saveCredentials();
  }

  public removeSavedDevice(deviceId: string): void {
    const next = this.savedDevices.filter((d) => d.id !== deviceId);
    if (next.length !== this.savedDevices.length) {
      this.savedDevices = next;
      this._saveCredentials();
    }
  }

  public setUpdateChannel(channel: UpdateChannel): void {
    this.updateChannel = channel === "stable" ? "stable" : "experimental";
    this._savePrefs();
  }

  public setCloudflareTransferEnabled(enabled: boolean): void {
    this.cloudflareTransferEnabled = Boolean(enabled);
    if (!this.cloudflareTransferEnabled) {
      this.mediaPublicUrl = "";
    }
    this._savePrefs();
  }

  public setTmpfilesTransferEnabled(enabled: boolean): void {
    this.tmpfilesTransferEnabled = Boolean(enabled);
    if (this.tmpfilesTransferEnabled) {
      this.mediaPublicUrl = "";
    }
    this._savePrefs();
  }

  public setTmpfilesEncryptEnabled(enabled: boolean): void {
    this.tmpfilesEncryptEnabled = Boolean(enabled);
    this._savePrefs();
  }
}
