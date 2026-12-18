import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  shell,
  Tray,
} from "electron";
import path from "node:path";
import type {
  ApprovalRequest,
  MediatorState,
  SecurityMode,
  ThemeMode,
  TunnelState,
} from "../shared/types";
import { Config } from "./config";
import { FlightRecorder } from "./flight_recorder";
import { ApprovalManager } from "./security";
import { PiMCPServer } from "./server";
import { SkillRegistry } from "./skills";
import { TailscaleManager } from "./tailscale";

const NO_FUNNEL = process.argv.includes("--no-funnel");

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let cleanupStarted = false;

let tunnelState: TunnelState = "stopped";
let tunnelError = "";

const config = new Config({ port: 3847 });
const recorder = new FlightRecorder(path.join(config.dataDir, "logs"));
recorder.installCrashHooks(false);

const skills = new SkillRegistry({
  workspaceRoot: config.rootDir,
  includeGlobalAgentsSkills: config.includeGlobalAgentsSkills,
});

const approvals = new ApprovalManager({
  onChange: () => emitState(),
  onNewRequest: (req) => notifyApprovalNeeded(req),
});

const mcpServer = new PiMCPServer({
  config,
  skills,
  approvals,
  recorder,
  onActivityChange: () => emitState(),
});

const tailscale = new TailscaleManager();

function resolveAppIconPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "app.asar", "assets", "icon.png")
    : path.resolve(__dirname, "..", "..", "assets", "icon.png");
}

function buildState(): MediatorState {
  const localUrl = `http://${config.host}:${config.port}/mcp`;
  const mcpUrl = config.publicUrl ? `${config.publicUrl}/mcp` : localUrl;
  return {
    rootDir: config.rootDir,
    recentWorkspaces: config.recentWorkspaces,
    securityMode: config.securityMode,
    unrestricted: config.unrestricted,
    includeGlobalAgentsSkills: config.includeGlobalAgentsSkills,
    autoStartFunnel: config.autoStartFunnel,
    theme: config.theme,
    resolvedDark: nativeTheme.shouldUseDarkColors,
    tunnelState,
    tunnelError,
    publicUrl: config.publicUrl,
    workspaceEpoch: mcpServer.workspaceEpoch,
    sessionEstablished: mcpServer.sessionEstablished,
    logsDir: recorder.logsDir,
    skills: skills.listSkills(),
    pendingApprovals: approvals.listPending(),
    activities: mcpServer.listActivities(),
    connection: {
      mcpUrl,
      localUrl,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      adminPassword: config.adminPassword,
      bearerToken: config.bearerToken,
    },
  };
}

function emitState(): void {
  const state = buildState();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("pi:state", state);
  }
  updateTrayMenu();
}

function showAndFocusWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function notifyApprovalNeeded(req: ApprovalRequest): void {
  const shouldAlert =
    !mainWindow ||
    mainWindow.isDestroyed() ||
    !mainWindow.isVisible() ||
    mainWindow.isMinimized() ||
    !mainWindow.isFocused();

  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
    mainWindow.flashFrame(true);
  }

  if (shouldAlert && Notification.isSupported()) {
    const n = new Notification({
      title: req.riskLevel === "destructive" ? "Pi-MCP: Destructive Action Blocked" : "Pi-MCP: Approval Required",
      body: `${req.toolName}: ${req.summary}`,
      urgency: "critical",
    });
    n.on("click", () => showAndFocusWindow());
    n.show();
  }
}

async function startFunnelFlow(): Promise<MediatorState> {
  if (tunnelState === "starting" || tunnelState === "live") {
    return buildState();
  }
  tunnelState = "starting";
  tunnelError = "";
  emitState();

  try {
    const publicUrl = await tailscale.startFunnel(config.port);
    config.publicUrl = publicUrl;
    tunnelState = "live";
    tunnelError = "";
  } catch (err: unknown) {
    tunnelState = "error";
    tunnelError = err instanceof Error ? err.message : String(err);
  }
  emitState();
  return buildState();
}

async function stopFunnelFlow(): Promise<MediatorState> {
  if (tunnelState === "stopped" || tunnelState === "stopping") {
    return buildState();
  }
  tunnelState = "stopping";
  tunnelError = "";
  emitState();

  try {
    await tailscale.stopFunnel();
    config.publicUrl = "";
    tunnelState = "stopped";
  } catch (err: unknown) {
    tunnelState = "error";
    tunnelError = err instanceof Error ? err.message : String(err);
  }
  emitState();
  return buildState();
}

function updateTrayMenu(): void {
  if (!tray) return;
  const isLive = tunnelState === "live" || tunnelState === "starting";
  const menu = Menu.buildFromTemplate([
    {
      label: "Open Pi-MCP Mediator",
      click: () => showAndFocusWindow(),
    },
    { type: "separator" },
    {
      label: "Security Mode",
      submenu: [
        {
          label: "Turbo",
          type: "radio",
          checked: config.securityMode === "turbo",
          click: () => {
            config.setSecurityMode("turbo");
            emitState();
          },
        },
        {
          label: "Turbo Guarded",
          type: "radio",
          checked: config.securityMode === "turbo-guarded",
          click: () => {
            config.setSecurityMode("turbo-guarded");
            emitState();
          },
        },
        {
          label: "Request Review",
          type: "radio",
          checked: config.securityMode === "request-review",
          click: () => {
            config.setSecurityMode("request-review");
            emitState();
          },
        },
      ],
    },
    {
      label: isLive ? "Stop Funnel" : "Start Funnel",
      click: () => {
        if (isLive) {
          void stopFunnelFlow();
        } else {
          void startFunnelFlow();
        }
      },
    },
    { type: "separator" },
    {
      label: "Quit Pi-MCP",
      click: () => {
        void shutdownAndQuit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray(): void {
  const iconImg = nativeImage.createFromPath(resolveAppIconPath());
  tray = new Tray(iconImg.isEmpty() ? nativeImage.createEmpty() : iconImg);
  tray.setToolTip("Pi-MCP Mediator");
  tray.on("click", () => showAndFocusWindow());
  tray.on("double-click", () => showAndFocusWindow());
  updateTrayMenu();
}

function createWindow(): void {
  const isDark = nativeTheme.shouldUseDarkColors;
  const iconImg = nativeImage.createFromPath(resolveAppIconPath());
  mainWindow = new BrowserWindow({
    width: 920,
    height: 680,
    minWidth: 740,
    minHeight: 520,
    title: "Pi-MCP Mediator",
    icon: iconImg.isEmpty() ? undefined : iconImg,
    backgroundColor: isDark ? "#111318" : "#F8F9FA",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.resolve(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.on("focus", () => {
    mainWindow?.flashFrame(false);
  });

  mainWindow.on("close", (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  const htmlPath = path.resolve(__dirname, "..", "renderer", "index.html");
  void mainWindow.loadFile(htmlPath);
}

async function shutdownAndQuit(): Promise<void> {
  if (cleanupStarted) return;
  cleanupStarted = true;
  isQuitting = true;
  try {
    await tailscale.stopFunnel();
  } catch {
    // ignore cleanup failure
  }
  try {
    await mcpServer.stop();
  } catch {
    // ignore cleanup failure
  }
  tray?.destroy();
  tray = null;
  app.quit();
}

function registerIpcHandlers(): void {
  ipcMain.handle("pi:getState", () => buildState());

  ipcMain.handle("pi:pickWorkspace", async () => {
    if (!mainWindow) return buildState();
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Select Workspace Root",
      defaultPath: config.rootDir,
      properties: ["openDirectory"],
    });
    if (!res.canceled && res.filePaths[0]) {
      config.setRootDir(res.filePaths[0]);
      skills.refresh(config.rootDir, config.includeGlobalAgentsSkills);
      mcpServer.bumpWorkspaceEpoch();
      emitState();
    }
    return buildState();
  });

  ipcMain.handle("pi:setWorkspace", (_e, dir: string) => {
    config.setRootDir(dir);
    skills.refresh(config.rootDir, config.includeGlobalAgentsSkills);
    mcpServer.bumpWorkspaceEpoch();
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setSecurityMode", (_e, mode: SecurityMode) => {
    config.setSecurityMode(mode);
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setUnrestricted", (_e, unrestricted: boolean) => {
    config.setUnrestricted(Boolean(unrestricted));
    mcpServer.bumpWorkspaceEpoch();
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setIncludeGlobalAgentsSkills", (_e, include: boolean) => {
    config.setIncludeGlobalAgentsSkills(Boolean(include));
    skills.refresh(config.rootDir, config.includeGlobalAgentsSkills);
    mcpServer.bumpWorkspaceEpoch();
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setAutoStartFunnel", (_e, autoStart: boolean) => {
    config.setAutoStartFunnel(Boolean(autoStart));
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setTheme", (_e, theme: ThemeMode) => {
    config.setTheme(theme);
    nativeTheme.themeSource = theme;
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:startFunnel", () => startFunnelFlow());
  ipcMain.handle("pi:stopFunnel", () => stopFunnelFlow());

  ipcMain.handle("pi:newSession", () => {
    mcpServer.resetSession();
    emitState();
    return buildState();
  });

  ipcMain.handle(
    "pi:resolveApproval",
    (_e, id: string, approved: boolean, note?: string, allowScopeDir?: string) => {
      approvals.resolveApproval(id, Boolean(approved), note, allowScopeDir);
      emitState();
      return buildState();
    },
  );

  ipcMain.handle("pi:readSkillDocument", (_e, name: string) => {
    return skills.readSkill(name);
  });

  ipcMain.handle("pi:openLogsFolder", async () => {
    await shell.openPath(recorder.logsDir);
  });

  ipcMain.handle("pi:copyText", (_e, text: string) => {
    clipboard.writeText(String(text || ""));
  });

  ipcMain.handle("pi:quitApp", () => {
    void shutdownAndQuit();
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showAndFocusWindow();
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId("com.mantissa.pimcp");
    nativeTheme.themeSource = config.theme;
    nativeTheme.on("updated", () => emitState());

    registerIpcHandlers();
    await mcpServer.start();
    createTray();
    createWindow();

    if (!NO_FUNNEL && config.autoStartFunnel) {
      void startFunnelFlow();
    }
  });

  app.on("before-quit", (e) => {
    if (!cleanupStarted) {
      e.preventDefault();
      void shutdownAndQuit();
    }
  });

  app.on("window-all-closed", () => {
    // Stay resident in Windows system tray until Quit is chosen
  });

  process.on("SIGINT", () => void shutdownAndQuit());
  process.on("SIGTERM", () => void shutdownAndQuit());
}
