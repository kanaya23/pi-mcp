export type SecurityMode = "turbo" | "turbo-guarded" | "request-review";
export type ThemeMode = "system" | "light" | "dark";
export type TunnelState = "stopped" | "starting" | "live" | "stopping" | "error";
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
}

export interface ConnectionInfo {
  mcpUrl: string;
  localUrl: string;
  clientId: string;
  clientSecret: string;
  adminPassword: string;
  bearerToken: string;
}

export interface MediatorState {
  rootDir: string;
  recentWorkspaces: string[];
  securityMode: SecurityMode;
  unrestricted: boolean;
  includeGlobalAgentsSkills: boolean;
  autoStartFunnel: boolean;
  theme: ThemeMode;
  resolvedDark: boolean;
  tunnelState: TunnelState;
  tunnelError: string;
  publicUrl: string;
  workspaceEpoch: number;
  sessionEstablished: boolean;
  logsDir: string;
  skills: SkillSummary[];
  pendingApprovals: ApprovalRequest[];
  activities: ActivityEntry[];
  connection: ConnectionInfo;
}

export interface PiMcpApi {
  getState(): Promise<MediatorState>;
  pickWorkspace(): Promise<MediatorState>;
  setWorkspace(dir: string): Promise<MediatorState>;
  setSecurityMode(mode: SecurityMode): Promise<MediatorState>;
  setUnrestricted(unrestricted: boolean): Promise<MediatorState>;
  setIncludeGlobalAgentsSkills(include: boolean): Promise<MediatorState>;
  setAutoStartFunnel(autoStart: boolean): Promise<MediatorState>;
  setTheme(theme: ThemeMode): Promise<MediatorState>;
  startFunnel(): Promise<MediatorState>;
  stopFunnel(): Promise<MediatorState>;
  newSession(): Promise<MediatorState>;
  resolveApproval(
    id: string,
    approved: boolean,
    note?: string,
    allowScopeDir?: string,
  ): Promise<MediatorState>;
  readSkillDocument(name: string): Promise<SkillDocument | null>;
  openLogsFolder(): Promise<void>;
  copyText(text: string): Promise<void>;
  quitApp(): Promise<void>;
  onStateChange(listener: (state: MediatorState) => void): () => void;
}
