import { contextBridge, ipcRenderer } from "electron";
import type { MediatorState, PiMcpApi, SecurityMode, SkillDocument, ThemeMode } from "../shared/types";

const api: PiMcpApi = {
  getState: () => ipcRenderer.invoke("pi:getState") as Promise<MediatorState>,
  pickWorkspace: () => ipcRenderer.invoke("pi:pickWorkspace") as Promise<MediatorState>,
  setWorkspace: (dir: string) => ipcRenderer.invoke("pi:setWorkspace", dir) as Promise<MediatorState>,
  setSecurityMode: (mode: SecurityMode) =>
    ipcRenderer.invoke("pi:setSecurityMode", mode) as Promise<MediatorState>,
  setUnrestricted: (unrestricted: boolean) =>
    ipcRenderer.invoke("pi:setUnrestricted", unrestricted) as Promise<MediatorState>,
  setIncludeGlobalAgentsSkills: (include: boolean) =>
    ipcRenderer.invoke("pi:setIncludeGlobalAgentsSkills", include) as Promise<MediatorState>,
  setAutoStartFunnel: (autoStart: boolean) =>
    ipcRenderer.invoke("pi:setAutoStartFunnel", autoStart) as Promise<MediatorState>,
  setTheme: (theme: ThemeMode) => ipcRenderer.invoke("pi:setTheme", theme) as Promise<MediatorState>,
  startFunnel: () => ipcRenderer.invoke("pi:startFunnel") as Promise<MediatorState>,
  stopFunnel: () => ipcRenderer.invoke("pi:stopFunnel") as Promise<MediatorState>,
  newSession: () => ipcRenderer.invoke("pi:newSession") as Promise<MediatorState>,
  resolveApproval: (id: string, approved: boolean, note?: string, allowScopeDir?: string) =>
    ipcRenderer.invoke("pi:resolveApproval", id, approved, note, allowScopeDir) as Promise<MediatorState>,
  readSkillDocument: (name: string) =>
    ipcRenderer.invoke("pi:readSkillDocument", name) as Promise<SkillDocument | null>,
  openLogsFolder: () => ipcRenderer.invoke("pi:openLogsFolder") as Promise<void>,
  copyText: (text: string) => ipcRenderer.invoke("pi:copyText", text) as Promise<void>,
  quitApp: () => ipcRenderer.invoke("pi:quitApp") as Promise<void>,
  onStateChange: (listener: (state: MediatorState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: MediatorState) => listener(state);
    ipcRenderer.on("pi:state", handler);
    return () => ipcRenderer.removeListener("pi:state", handler);
  },
};

contextBridge.exposeInMainWorld("piMcp", api);
