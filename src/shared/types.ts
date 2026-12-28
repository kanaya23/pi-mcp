export type SecurityMode = "turbo" | "turbo-guarded" | "request-review";
export type ThemeMode = "system" | "light" | "dark";
export type UiStyle = "material" | "swiss-cli" | "powerline";
export type TunnelState = "stopped" | "starting" | "live" | "stopping" | "error";
export type TunnelProvider = "auto" | "ngrok" | "cloudflare" | "ssh" | "tailscale" | "local";
export type ActiveTunnelProvider = "ngrok" | "cloudflare" | "ssh" | "tailscale" | "local" | "";
export type SkillSource = "workspace" | "personal" | "plugin" | "global";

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
  quitApp(): Promise<void>;
  onStateChange(listener: (state: MediatorState) => void): () => void;
}
