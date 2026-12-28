import { contextBridge, ipcRenderer } from "electron";
import type {
  DeviceRole,
  InstructionsConfig,
  MediatorState,
  PiMcpApi,
  SecurityMode,
  SkillDocument,
  ThemeMode,
  TunnelProvider,
  UiStyle,
  UpdateChannel,
} from "../shared/types";

const api: PiMcpApi = {
  getState: () => ipcRenderer.invoke("pi:getState") as Promise<MediatorState>,
  pickWorkspace: () => ipcRenderer.invoke("pi:pickWorkspace") as Promise<MediatorState>,
  setWorkspace: (dir: string) => ipcRenderer.invoke("pi:setWorkspace", dir) as Promise<MediatorState>,
  removeRecentWorkspace: (dir: string) =>
    ipcRenderer.invoke("pi:removeRecentWorkspace", dir) as Promise<MediatorState>,
  togglePinWorkspace: (dir: string) =>
    ipcRenderer.invoke("pi:togglePinWorkspace", dir) as Promise<MediatorState>,
  setRememberWorkspaceBoundary: (remember: boolean) =>
    ipcRenderer.invoke("pi:setRememberWorkspaceBoundary", remember) as Promise<MediatorState>,
  setSecurityMode: (mode: SecurityMode) =>
    ipcRenderer.invoke("pi:setSecurityMode", mode) as Promise<MediatorState>,
  setUnrestricted: (unrestricted: boolean) =>
    ipcRenderer.invoke("pi:setUnrestricted", unrestricted) as Promise<MediatorState>,
  setIncludeGlobalAgentsSkills: (include: boolean) =>
    ipcRenderer.invoke("pi:setIncludeGlobalAgentsSkills", include) as Promise<MediatorState>,
  setAutoStartFunnel: (autoStart: boolean) =>
    ipcRenderer.invoke("pi:setAutoStartFunnel", autoStart) as Promise<MediatorState>,
  setTunnelProvider: (provider: TunnelProvider) =>
    ipcRenderer.invoke("pi:setTunnelProvider", provider) as Promise<MediatorState>,
  setNgrokConfig: (authToken: string, domain: string) =>
    ipcRenderer.invoke("pi:setNgrokConfig", authToken, domain) as Promise<MediatorState>,
  setTheme: (theme: ThemeMode) => ipcRenderer.invoke("pi:setTheme", theme) as Promise<MediatorState>,
  setUiStyle: (style: UiStyle) => ipcRenderer.invoke("pi:setUiStyle", style) as Promise<MediatorState>,
  startFunnel: () => ipcRenderer.invoke("pi:startFunnel") as Promise<MediatorState>,
  stopFunnel: () => ipcRenderer.invoke("pi:stopFunnel") as Promise<MediatorState>,
  newSession: (agentId?: string) =>
    ipcRenderer.invoke("pi:newSession", agentId) as Promise<MediatorState>,
  closeAgent: (agentId: string) =>
    ipcRenderer.invoke("pi:closeAgent", agentId) as Promise<MediatorState>,
  exportTranscript: () =>
    ipcRenderer.invoke("pi:exportTranscript") as Promise<{
      ok: boolean;
      path?: string;
      count: number;
      error?: string;
    }>,
  resolveApproval: (id: string, approved: boolean, note?: string, allowScopeDir?: string) =>
    ipcRenderer.invoke("pi:resolveApproval", id, approved, note, allowScopeDir) as Promise<MediatorState>,
  readSkillDocument: (name: string) =>
    ipcRenderer.invoke("pi:readSkillDocument", name) as Promise<SkillDocument | null>,
  toggleMuteSkill: (name: string) =>
    ipcRenderer.invoke("pi:toggleMuteSkill", name) as Promise<MediatorState>,
  setCustomHook: (text: string) =>
    ipcRenderer.invoke("pi:setCustomHook", text) as Promise<MediatorState>,
  setDirectiveToggles: (
    patch: Partial<
      Pick<
        InstructionsConfig,
        "includeGlobalGeminiMd" | "includeWorkspaceAgentsMd" | "includeJournalSummary"
      >
    >,
  ) => ipcRenderer.invoke("pi:setDirectiveToggles", patch) as Promise<MediatorState>,
  pickInstructionFile: () => ipcRenderer.invoke("pi:pickInstructionFile") as Promise<MediatorState>,
  removeInstructionFile: (filePath: string) =>
    ipcRenderer.invoke("pi:removeInstructionFile", filePath) as Promise<MediatorState>,
  previewEstablishPayload: () => ipcRenderer.invoke("pi:previewEstablishPayload") as Promise<string>,
  killBackgroundTask: (id: string) =>
    ipcRenderer.invoke("pi:killBackgroundTask", id) as Promise<MediatorState>,
  revokeAllowedDir: (dir: string, agentId?: string) =>
    ipcRenderer.invoke("pi:revokeAllowedDir", dir, agentId) as Promise<MediatorState>,
  openFolder: (dirPath: string) => ipcRenderer.invoke("pi:openFolder", dirPath) as Promise<void>,
  openFile: (filePath: string) => ipcRenderer.invoke("pi:openFile", filePath) as Promise<void>,
  openLogsFolder: () => ipcRenderer.invoke("pi:openLogsFolder") as Promise<void>,
  copyText: (text: string) => ipcRenderer.invoke("pi:copyText", text) as Promise<void>,
  setRole: (role: DeviceRole) => ipcRenderer.invoke("pi:setRole", role) as Promise<MediatorState>,
  setTailnetAccess: (enabled: boolean) =>
    ipcRenderer.invoke("pi:setTailnetAccess", enabled) as Promise<MediatorState>,
  discoverDevices: () => ipcRenderer.invoke("pi:discoverDevices") as Promise<MediatorState>,
  selectDevice: (deviceId: string) =>
    ipcRenderer.invoke("pi:selectDevice", deviceId) as Promise<MediatorState>,
  removeDevice: (deviceId: string) =>
    ipcRenderer.invoke("pi:removeDevice", deviceId) as Promise<MediatorState>,
  claimPairingCode: (code: string) =>
    ipcRenderer.invoke("pi:claimPairingCode", code) as Promise<{
      ok: boolean;
      state: MediatorState;
      message: string;
    }>,
  startShareSession: (transport: "lan" | "cloudflare") =>
    ipcRenderer.invoke("pi:startShareSession", transport) as Promise<MediatorState>,
  stopShareSession: () => ipcRenderer.invoke("pi:stopShareSession") as Promise<MediatorState>,
  setPersistLanShare: (enabled: boolean) =>
    ipcRenderer.invoke("pi:setPersistLanShare", enabled) as Promise<MediatorState>,
  setCloudflareTransfer: (enabled: boolean) =>
    ipcRenderer.invoke("pi:setCloudflareTransfer", enabled) as Promise<MediatorState>,
  setTmpfilesTransfer: (enabled: boolean) =>
    ipcRenderer.invoke("pi:setTmpfilesTransfer", enabled) as Promise<MediatorState>,
  setTmpfilesEncrypt: (enabled: boolean) =>
    ipcRenderer.invoke("pi:setTmpfilesEncrypt", enabled) as Promise<MediatorState>,
  setUpdateChannel: (channel: UpdateChannel) =>
    ipcRenderer.invoke("pi:setUpdateChannel", channel) as Promise<MediatorState>,
  checkForUpdates: () => ipcRenderer.invoke("pi:checkForUpdates") as Promise<MediatorState>,
  applyUpdate: () => ipcRenderer.invoke("pi:applyUpdate") as Promise<MediatorState>,
  quitApp: () => ipcRenderer.invoke("pi:quitApp") as Promise<void>,
  onStateChange: (listener: (state: MediatorState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: MediatorState) => listener(state);
    ipcRenderer.on("pi:state", handler);
    return () => ipcRenderer.removeListener("pi:state", handler);
  },
};

contextBridge.exposeInMainWorld("piMcp", api);
