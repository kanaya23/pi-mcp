export type SecurityMode = "turbo" | "turbo-guarded" | "request-review";
export type ThemeMode = "system" | "light" | "dark";
export type UiStyle = "material" | "swiss-cli" | "powerline" | "linux-tui";
export type TunnelState = "stopped" | "starting" | "live" | "stopping" | "error";
export type TunnelProvider = "auto" | "ngrok" | "cloudflare" | "ssh" | "tailscale" | "local";
export type ActiveTunnelProvider = "ngrok" | "cloudflare" | "ssh" | "tailscale" | "local" | "";
export type SkillSource = "workspace" | "personal" | "plugin" | "global";
export type DeviceRole = "controller" | "node";
export type DeviceTransport = "local" | "tailscale" | "lan" | "cloudflare" | "ssh";
export type UpdateChannel = "stable" | "experimental";
export type CloudflareTransferStatus = "off" | "starting" | "live" | "retrying";

export interface CloudflareTransferState {
  enabled: boolean;
  status: CloudflareTransferStatus;
  url: string;
  attempt: number;
  retryInSec: number;
  error: string;
}
export type UpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "up-to-date"
  | "downloading"
  | "downloaded"
  | "error";
export type InstallMode = "portable-win" | "appimage-linux" | "deb-linux" | "dev-local";

export interface UpdateState {
  status: UpdateStatus;
  channel: UpdateChannel;
  currentVersion: string;
  latestVersion: string;
  latestTag: string;
  releaseUrl: string;
  assetName: string;
  assetUrl: string;
  installMode: InstallMode;
  isChannelSwitch: boolean;
  isDowngrade: boolean;
  progress: number;
  downloadedPath: string;
  message: string;
  error: string;
  checkedAt: number;
}

export interface DevicePeer {
  id: string;
  name: string;
  dnsName?: string;
  url: string;
  ip?: string;
  os: string;
  transport: DeviceTransport;
  online: boolean;
  piMcpDetected: boolean;
  piMcpVersion?: string;
  role?: DeviceRole;
  trusted?: boolean;
  ephemeral?: boolean;
  lastSeen?: number;
}

export interface PairingPayload {
  v: 1;
  url: string;
  token: string;
  name: string;
  os: string;
  transport: "lan" | "cloudflare" | "ssh" | "tailscale";
  deviceId?: string;
  expiresAt?: number;
}

export interface ShareSessionState {
  active: boolean;
  transport: "lan" | "cloudflare" | "ssh" | "";
  url: string;
  payload: string;
  qrSvg: string;
  expiresAt: number;
  error: string;
}

export interface SkillSummary {
  name: string;
  description: string;
  source: SkillSource;
  skillPath: string;
  baseDir: string;
}

export interface SkillDocument extends SkillSummary {
  content: string;
  references: string[];
}

export interface ApprovalRequest {
  id: string;
  toolName: string;
  riskLevel: "destructive" | "review";
  reason: string;
  summary: string;
  argsPreview: string;
  allowScopeDir?: string;
  agentId?: string;
  agentName?: string;
  createdAt: number;
  expiresAt: number;
}

export interface ApprovalDecision {
  approved: boolean;
  note?: string;
  allowScopeDir?: string;
  timedOut?: boolean;
}

export type ActivityOutcome = "ok" | "error" | "blocked" | "denied" | "pending";

export interface ActivityEntry {
  id: string;
  timestamp: string;
  toolName: string;
  summary: string;
  argsJson: string;
  outcome: ActivityOutcome;
  durationMs?: number;
  detail?: string;
  deviceId?: string;
  deviceName?: string;
  agentId?: string;
  agentName?: string;
}

export interface ConnectionInfo {
  mcpUrl: string;
  localUrl: string;
  clientId: string;
  clientSecret: string;
  adminPassword: string;
  bearerToken: string;
}

export interface InstructionSourceSummary {
  id: "global" | "workspace" | "journal" | "custom";
  label: string;
  path: string;
  enabled: boolean;
  bytes: number;
}

export interface InstructionsConfig {
  customHook: string;
  includeGlobalGeminiMd: boolean;
  includeWorkspaceAgentsMd: boolean;
  includeJournalSummary: boolean;
  customFiles: string[];
}

export interface RunningTaskSummary {
  id: string;
  command: string;
  shell: string;
  cwd: string;
  startedAt: number;
  agentId?: string;
  agentName?: string;
}

export interface AgentSessionSummary {
  id: string;
  name: string;
  cwd: string;
  established: boolean;
  createdAt: number;
  lastSeenAt: number;
  allowedDirCount: number;
  pendingApprovalCount: number;
  runningTaskCount: number;
  activityCount: number;
}

export interface MediatorState {
  platform: NodeJS.Platform;
  rootDir: string;
  recentWorkspaces: string[];
  pinnedWorkspaces: string[];
  rememberWorkspaceBoundary: boolean;
  securityMode: SecurityMode;
  unrestricted: boolean;
  includeGlobalAgentsSkills: boolean;
  autoStartFunnel: boolean;
  theme: ThemeMode;
  uiStyle: UiStyle;
  resolvedDark: boolean;
  tunnelState: TunnelState;
  tunnelProvider: TunnelProvider;
  activeTunnelProvider: ActiveTunnelProvider;
  tunnelStatusNote: string;
  tunnelError: string;
  publicUrl: string;
  ngrokAuthToken: string;
  ngrokDomain: string;
  ngrokHasLocalConfig: boolean;
  workspaceEpoch: number;
  sessionEstablished: boolean;
  logsDir: string;
  skills: SkillSummary[];
  mutedSkills: string[];
  instructions: InstructionsConfig;
  detectedDirectives: InstructionSourceSummary[];
  runningTasks: RunningTaskSummary[];
  sessionAllowedDirs: string[];
  pendingApprovals: ApprovalRequest[];
  activities: ActivityEntry[];
  agents: AgentSessionSummary[];
  connection: ConnectionInfo;
  deviceId: string;
  role: DeviceRole;
  tailnetAccessEnabled: boolean;
  tailnetListenIp: string;
  tailnetListenError: string;
  activeDeviceId: string;
  devices: DevicePeer[];
  shareSession: ShareSessionState;
  persistLanShare: boolean;
  appVersion: string;
  updateChannel: UpdateChannel;
  updateState: UpdateState;
  cloudflareTransfer: CloudflareTransferState;
  tmpfilesTransferEnabled: boolean;
  tmpfilesEncryptEnabled: boolean;
}

export interface PiMcpApi {
  getState(): Promise<MediatorState>;
  pickWorkspace(): Promise<MediatorState>;
  setWorkspace(dir: string): Promise<MediatorState>;
  removeRecentWorkspace(dir: string): Promise<MediatorState>;
  togglePinWorkspace(dir: string): Promise<MediatorState>;
  setRememberWorkspaceBoundary(remember: boolean): Promise<MediatorState>;
  setSecurityMode(mode: SecurityMode): Promise<MediatorState>;
  setUnrestricted(unrestricted: boolean): Promise<MediatorState>;
  setIncludeGlobalAgentsSkills(include: boolean): Promise<MediatorState>;
  setAutoStartFunnel(autoStart: boolean): Promise<MediatorState>;
  setTunnelProvider(provider: TunnelProvider): Promise<MediatorState>;
  setNgrokConfig(authToken: string, domain: string): Promise<MediatorState>;
  setTheme(theme: ThemeMode): Promise<MediatorState>;
  setUiStyle(style: UiStyle): Promise<MediatorState>;
  startFunnel(): Promise<MediatorState>;
  stopFunnel(): Promise<MediatorState>;
  newSession(agentId?: string): Promise<MediatorState>;
  closeAgent(agentId: string): Promise<MediatorState>;
  exportTranscript(): Promise<{ ok: boolean; path?: string; count: number; error?: string }>;
  resolveApproval(
    id: string,
    approved: boolean,
    note?: string,
    allowScopeDir?: string,
  ): Promise<MediatorState>;
  readSkillDocument(name: string): Promise<SkillDocument | null>;
  toggleMuteSkill(name: string): Promise<MediatorState>;
  setCustomHook(text: string): Promise<MediatorState>;
  setDirectiveToggles(
    patch: Partial<
      Pick<
        InstructionsConfig,
        "includeGlobalGeminiMd" | "includeWorkspaceAgentsMd" | "includeJournalSummary"
      >
    >,
  ): Promise<MediatorState>;
  pickInstructionFile(): Promise<MediatorState>;
  removeInstructionFile(filePath: string): Promise<MediatorState>;
  previewEstablishPayload(): Promise<string>;
  killBackgroundTask(id: string): Promise<MediatorState>;
  revokeAllowedDir(dir: string, agentId?: string): Promise<MediatorState>;
  openFolder(dirPath: string): Promise<void>;
  openFile(filePath: string): Promise<void>;
  openLogsFolder(): Promise<void>;
  copyText(text: string): Promise<void>;
  setRole(role: DeviceRole): Promise<MediatorState>;
  setTailnetAccess(enabled: boolean): Promise<MediatorState>;
  discoverDevices(): Promise<MediatorState>;
  selectDevice(deviceId: string): Promise<MediatorState>;
  removeDevice(deviceId: string): Promise<MediatorState>;
  claimPairingCode(code: string): Promise<{ ok: boolean; state: MediatorState; message: string }>;
  startShareSession(transport: "lan" | "cloudflare"): Promise<MediatorState>;
  stopShareSession(): Promise<MediatorState>;
  setPersistLanShare(enabled: boolean): Promise<MediatorState>;
  setCloudflareTransfer(enabled: boolean): Promise<MediatorState>;
  setTmpfilesTransfer(enabled: boolean): Promise<MediatorState>;
  setTmpfilesEncrypt(enabled: boolean): Promise<MediatorState>;
  setUpdateChannel(channel: UpdateChannel): Promise<MediatorState>;
  checkForUpdates(): Promise<MediatorState>;
  applyUpdate(): Promise<MediatorState>;
  quitApp(): Promise<void>;
  onStateChange(listener: (state: MediatorState) => void): () => void;
}
