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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ActiveTunnelProvider,
  ApprovalRequest,
  CloudflareTransferState,
  DeviceRole,
  InstructionsConfig,
  MediatorState,
  SecurityMode,
  ShareSessionState,
  ThemeMode,
  TunnelProvider,
  TunnelState,
  UiStyle,
  UpdateChannel,
  UpdateState,
} from "../shared/types";
import { encodePairingPayload, renderQrSvg } from "../shared/pairing";
import { Config } from "./config";
import { detectLocalLanIpv4, probeDeviceHealth } from "./devices";
import { FlightRecorder } from "./flight_recorder";
import { ApprovalManager } from "./security";
import { formatTranscriptMarkdown, PiMCPServer } from "./server";
import { SkillRegistry } from "./skills";
import { TailscaleManager } from "./tailscale";
import { hasLocalNgrokAuthToken, TunnelManager } from "./tunnel";
import {
  checkUpstreamUpdate,
  detectInstallMode,
  downloadAndApplyUpdate,
  makeInitialUpdateState,
} from "./updater";

const NO_FUNNEL = process.argv.includes("--no-funnel");

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let cleanupStarted = false;

let tunnelState: TunnelState = "stopped";
let activeTunnelProvider: ActiveTunnelProvider = "";
let tunnelStatusNote = "";
let tunnelError = "";
let tailnetListenError = "";
const installMode = detectInstallMode(app.isPackaged);
let updateState: UpdateState = makeInitialUpdateState(app.getVersion(), "experimental", installMode);
let cfTransferState: CloudflareTransferState = {
  enabled: false,
  status: "off",
  url: "",
  attempt: 0,
  retryInSec: 0,
  error: "",
};
let cfGen = 0;
let tunnelGen = 0;
let shareGen = 0;
let updateCheckGen = 0;
let updateCheckTimer: NodeJS.Timeout | null = null;
let cfRetryTimer: NodeJS.Timeout | null = null;
let cfCountdownTimer: NodeJS.Timeout | null = null;
let shareSession: ShareSessionState = {
  active: false,
  transport: "",
  url: "",
  payload: "",
  qrSvg: "",
  expiresAt: 0,
  error: "",
};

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
  onDevicesChange: () => emitState(),
});

const tunnel = new TunnelManager(config.dataDir);
const shareTunnel = new TunnelManager(config.dataDir);
const mediaTunnel = new TunnelManager(config.dataDir);
const tailscaleMgr = new TailscaleManager();

function resolveAppIconPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "app.asar", "assets", "icon.png")
    : path.resolve(__dirname, "..", "..", "assets", "icon.png");
}

function shouldHideToTrayOnClose(): boolean {
  if (process.platform !== "linux") return true;
  // Stock GNOME hides the system tray unless AppIndicator extension is installed;
  // quit cleanly on window close on GNOME so the app never becomes unreachable.
  const desktop = (process.env.XDG_CURRENT_DESKTOP || "").toLowerCase();
  if (desktop.includes("gnome")) return false;
  return Boolean(tray);
}

function buildState(): MediatorState {
  const localUrl = `http://${config.host}:${config.port}/mcp`;
  const mcpUrl = config.publicUrl ? `${config.publicUrl}/mcp` : localUrl;
  return {
    platform: process.platform,
    rootDir: config.rootDir,
    recentWorkspaces: config.recentWorkspaces,
    pinnedWorkspaces: config.pinnedWorkspaces,
    rememberWorkspaceBoundary: config.rememberWorkspaceBoundary,
    securityMode: config.securityMode,
    unrestricted: config.unrestricted,
    includeGlobalAgentsSkills: config.includeGlobalAgentsSkills,
    autoStartFunnel: config.autoStartFunnel,
    theme: config.theme,
    uiStyle: config.uiStyle,
    resolvedDark: nativeTheme.shouldUseDarkColors,
    tunnelState,
    tunnelProvider: config.tunnelProvider,
    activeTunnelProvider,
    tunnelStatusNote,
    tunnelError,
    publicUrl: config.publicUrl,
    ngrokAuthToken: config.ngrokAuthToken,
    ngrokDomain: config.ngrokDomain,
    ngrokHasLocalConfig: hasLocalNgrokAuthToken(),
    workspaceEpoch: mcpServer.workspaceEpoch,
    sessionEstablished: mcpServer.sessionEstablished,
    logsDir: recorder.logsDir,
    skills: skills.listSkills(),
    mutedSkills: config.mutedSkills,
    instructions: config.instructions,
    detectedDirectives: skills.listDetectedDirectives({
      workspaceRoot: config.rootDir,
      instructions: config.instructions,
    }),
    runningTasks: mcpServer.toolset.listRunningTasks(),
    sessionAllowedDirs: mcpServer.listAllowedDirs(),
    pendingApprovals: approvals.listPending(),
    activities: mcpServer.listActivities(),
    agents: mcpServer.listAgents(),
    connection: {
      mcpUrl,
      localUrl,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      adminPassword: config.adminPassword,
      bearerToken: config.bearerToken,
    },
    deviceId: config.deviceId,
    role: config.role,
    tailnetAccessEnabled: config.tailnetAccessEnabled,
    tailnetListenIp: mcpServer.getRemoteBindInfo("tailscale").ip,
    tailnetListenError,
    activeDeviceId: config.activeDeviceId,
    devices: mcpServer.deviceRegistry.listPeers(),
    shareSession: { ...shareSession },
    persistLanShare: config.persistLanShare,
    appVersion: app.getVersion(),
    updateChannel: config.updateChannel,
    updateState: { ...updateState },
    cloudflareTransfer: { ...cfTransferState },
    tmpfilesTransferEnabled: config.tmpfilesTransferEnabled,
    tmpfilesEncryptEnabled: config.tmpfilesEncryptEnabled,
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
  if (config.tunnelProvider === "local") {
    config.publicUrl = "";
    activeTunnelProvider = "local";
    tunnelState = "stopped";
    tunnelStatusNote = "";
    tunnelError = "";
    emitState();
    return buildState();
  }
  const gen = ++tunnelGen;
  tunnelState = "starting";
  tunnelStatusNote = "Initializing tunnel...";
  tunnelError = "";
  emitState();

  try {
    const res = await tunnel.start(
      config.port,
      config.tunnelProvider,
      (note) => {
        if (gen !== tunnelGen) return;
        tunnelStatusNote = note;
        emitState();
      },
      (prov, code) => {
        if (gen !== tunnelGen || cleanupStarted || tunnelState !== "live") return;
        config.publicUrl = "";
        activeTunnelProvider = "";
        tunnelStatusNote = "";
        tunnelState = "error";
        tunnelError = `${prov} tunnel closed unexpectedly (code ${code ?? "null"}). Click Retry to reconnect.`;
        emitState();
      },
      { authToken: config.ngrokAuthToken, domain: config.ngrokDomain },
    );
    if (gen !== tunnelGen) {
      await tunnel.stop().catch(() => undefined);
      return buildState();
    }
    config.publicUrl = res.publicUrl;
    activeTunnelProvider = res.activeProvider;
    tunnelStatusNote = "";
    tunnelState = res.publicUrl ? "live" : "stopped";
    tunnelError = "";
  } catch (err: unknown) {
    if (gen !== tunnelGen) {
      return buildState();
    }
    activeTunnelProvider = "";
    tunnelStatusNote = "";
    tunnelState = "error";
    tunnelError = err instanceof Error ? err.message : String(err);
  }
  emitState();
  return buildState();
}

async function stopFunnelFlow(): Promise<MediatorState> {
  tunnelGen += 1;
  if (tunnelState === "stopped" || tunnelState === "stopping") {
    return buildState();
  }
  tunnelState = "stopping";
  tunnelStatusNote = "";
  tunnelError = "";
  emitState();

  try {
    await tunnel.stop();
    config.publicUrl = "";
    activeTunnelProvider = "";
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
      label: isLive ? "Stop Tunnel" : "Start Tunnel",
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
  tray.setToolTip(
    tunnelState === "live" && config.publicUrl
      ? `Pi-MCP Live (${activeTunnelProvider || "tunnel"}): ${config.publicUrl}`
      : "Pi-MCP Mediator",
  );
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
    if (!isQuitting && shouldHideToTrayOnClose()) {
      event.preventDefault();
      mainWindow?.hide();
    } else if (!isQuitting) {
      event.preventDefault();
      void shutdownAndQuit();
    }
  });

  const htmlPath = path.resolve(__dirname, "..", "renderer", "index.html");
  void mainWindow.loadFile(htmlPath);
}

async function syncTailnetListener(): Promise<void> {
  tailnetListenError = "";
  if (config.role !== "node" || !config.tailnetAccessEnabled) {
    if (mcpServer.getRemoteBindInfo("tailscale").ip) {
      await mcpServer.stopRemoteListener("tailscale");
    }
    return;
  }
  try {
    const tsIp = await tailscaleMgr.getSelfTailscaleIp();
    if (!tsIp) {
      throw new Error("Tailscale IPv4 (100.x.y.z) not found. Ensure Tailscale is signed in.");
    }
    await mcpServer.startRemoteListener(tsIp, "tailscale", config.port);
  } catch (err) {
    tailnetListenError = err instanceof Error ? err.message : String(err);
  }
}

async function syncPersistentLanListener(): Promise<void> {
  if (config.role !== "node" || !config.persistLanShare) {
    if (shareSession.active && shareSession.transport === "lan" && !shareSession.expiresAt) {
      await stopShareSessionFlow();
    }
    return;
  }
  await startShareSessionFlow("lan");
}

async function discoverTailnetDevices(): Promise<void> {
  if (config.role !== "controller") return;
  try {
    const snap = await tailscaleMgr.getStatusSnapshot();
    const probes = new Map<string, Awaited<ReturnType<typeof probeDeviceHealth>>>();
    await Promise.all(
      snap.peers
        .filter((p) => p.online)
        .map(async (p) => {
          const info = await probeDeviceHealth(`http://${p.ipv4}:${config.port}`, 1_500);
          probes.set(p.id, info);
        }),
    );
    mcpServer.deviceRegistry.mergeTailscalePeers(snap.peers, probes, snap.selfLogin, config.port);
  } catch {
    // Tailscale not installed/signed in: keep any QR-claimed/saved devices visible
  }
  await Promise.all(
    config.savedDevices.map(async (d) => {
      const health = await probeDeviceHealth(d.url, 1_500);
      mcpServer.deviceRegistry.upsertClaimedDevice(
        {
          v: 1,
          url: d.url,
          token: d.bearerToken,
          name: health.hostname || d.name,
          os: health.os || d.os,
          transport: d.transport === "local" ? "lan" : d.transport,
          deviceId: d.id,
          expiresAt: 0,
        },
        health,
      );
    }),
  );
}

async function stopShareSessionFlow(): Promise<void> {
  shareGen += 1;
  mcpServer.revokeEphemeralShareToken();
  if (mcpServer.getRemoteBindInfo("lan").ip) {
    await mcpServer.stopRemoteListener("lan");
  }
  await shareTunnel.stop().catch(() => undefined);
  shareSession = {
    active: false,
    transport: "",
    url: "",
    payload: "",
    qrSvg: "",
    expiresAt: 0,
    error: "",
  };
}

async function startShareSessionFlow(transport: "lan" | "cloudflare"): Promise<void> {
  const gen = ++shareGen;
  await stopShareSessionFlow();
  // stopShareSessionFlow bumped shareGen; capture the new active generation for this start flow
  const activeGen = ++shareGen;
  if (gen + 2 !== activeGen) {
    // Another stop/start raced during await stopShareSessionFlow()
    return;
  }
  const isPersistentLan = transport === "lan" && config.persistLanShare;
  const { token, expiresAt } = isPersistentLan
    ? { token: config.ensurePersistentLanToken(), expiresAt: 0 }
    : mcpServer.issueEphemeralShareToken();
  try {
    let url = "";
    if (transport === "lan") {
      const lanIp = detectLocalLanIpv4();
      if (!lanIp) {
        throw new Error("No local Wi-Fi/Ethernet IPv4 address detected.");
      }
      const boundPort = await mcpServer.startRemoteListener(lanIp, "lan", config.port);
      if (activeGen !== shareGen) {
        await mcpServer.stopRemoteListener("lan").catch(() => undefined);
        mcpServer.revokeEphemeralShareToken();
        return;
      }
      url = `http://${lanIp}:${boundPort}`;
    } else {
      const res = await shareTunnel.start(config.port, "cloudflare");
      if (activeGen !== shareGen) {
        await shareTunnel.stop().catch(() => undefined);
        mcpServer.revokeEphemeralShareToken();
        return;
      }
      url = res.publicUrl;
      if (!url) {
        throw new Error("Cloudflared tunnel did not return a URL.");
      }
    }
    const payload = encodePairingPayload({
      v: 1,
      url,
      token,
      name: os.hostname(),
      os: process.platform,
      transport,
      deviceId: config.deviceId,
      expiresAt,
    });
    const qrSvg = renderQrSvg(payload, 220);
    if (activeGen !== shareGen) {
      if (transport === "lan") {
        await mcpServer.stopRemoteListener("lan").catch(() => undefined);
      } else {
        await shareTunnel.stop().catch(() => undefined);
      }
      mcpServer.revokeEphemeralShareToken();
      return;
    }
    shareSession = {
      active: true,
      transport,
      url,
      payload,
      qrSvg,
      expiresAt,
      error: "",
    };
  } catch (err) {
    if (activeGen !== shareGen) {
      return;
    }
    mcpServer.revokeEphemeralShareToken();
    shareSession = {
      active: false,
      transport: "",
      url: "",
      payload: "",
      qrSvg: "",
      expiresAt: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function clearCfTimers(): void {
  if (cfRetryTimer) {
    clearTimeout(cfRetryTimer);
    cfRetryTimer = null;
  }
  if (cfCountdownTimer) {
    clearInterval(cfCountdownTimer);
    cfCountdownTimer = null;
  }
}

async function stopCloudflareTransfer(): Promise<void> {
  cfGen += 1;
  clearCfTimers();
  config.mediaPublicUrl = "";
  cfTransferState = {
    enabled: false,
    status: "off",
    url: "",
    attempt: 0,
    retryInSec: 0,
    error: "",
  };
  await mediaTunnel.stop().catch(() => undefined);
}

function scheduleCfRetry(gen: number, attempt: number, errorMsg: string): void {
  if (gen !== cfGen || cleanupStarted || !config.cloudflareTransferEnabled || config.tmpfilesTransferEnabled) return;
  clearCfTimers();
  config.mediaPublicUrl = "";
  const delays = [3, 5, 10, 15, 30];
  const waitSec = delays[Math.min(Math.max(0, attempt - 1), delays.length - 1)];
  cfTransferState = {
    enabled: true,
    status: "retrying",
    url: "",
    attempt,
    retryInSec: waitSec,
    error: errorMsg,
  };
  emitState();

  cfCountdownTimer = setInterval(() => {
    if (gen !== cfGen || cleanupStarted || !config.cloudflareTransferEnabled) {
      clearCfTimers();
      return;
    }
    if (cfTransferState.retryInSec > 1) {
      cfTransferState = { ...cfTransferState, retryInSec: cfTransferState.retryInSec - 1 };
      emitState();
    }
  }, 1_000);
  cfCountdownTimer.unref?.();

  cfRetryTimer = setTimeout(() => {
    clearCfTimers();
    if (gen === cfGen && !cleanupStarted && config.cloudflareTransferEnabled) {
      void runCloudflareTransferAttempt(gen, attempt + 1);
    }
  }, waitSec * 1_000);
  cfRetryTimer.unref?.();
}

async function runCloudflareTransferAttempt(gen: number, attempt: number): Promise<void> {
  if (gen !== cfGen || cleanupStarted || !config.cloudflareTransferEnabled || config.tmpfilesTransferEnabled) return;
  clearCfTimers();
  config.mediaPublicUrl = "";
  cfTransferState = {
    enabled: true,
    status: "starting",
    url: "",
    attempt,
    retryInSec: 0,
    error: "",
  };
  emitState();

  try {
    await mediaTunnel.stop().catch(() => undefined);
    if (gen !== cfGen || cleanupStarted || !config.cloudflareTransferEnabled) return;
    const res = await mediaTunnel.start(
      config.port,
      "cloudflare",
      undefined,
      (_prov, code) => {
        if (gen !== cfGen || cleanupStarted || !config.cloudflareTransferEnabled) return;
        scheduleCfRetry(gen, 1, `cloudflared exited unexpectedly (code ${code ?? "null"}).`);
      },
    );
    if (gen !== cfGen || cleanupStarted || !config.cloudflareTransferEnabled) {
      await mediaTunnel.stop().catch(() => undefined);
      return;
    }
    if (!res.publicUrl) {
      throw new Error("cloudflared did not return a public URL.");
    }
    config.mediaPublicUrl = res.publicUrl;
    cfTransferState = {
      enabled: true,
      status: "live",
      url: res.publicUrl,
      attempt,
      retryInSec: 0,
      error: "",
    };
    emitState();
  } catch (err) {
    if (gen !== cfGen || cleanupStarted || !config.cloudflareTransferEnabled) return;
    const msg = err instanceof Error ? err.message : String(err);
    scheduleCfRetry(gen, attempt, msg);
  }
}

function startCloudflareTransferLoop(): void {
  cfGen += 1;
  const gen = cfGen;
  void runCloudflareTransferAttempt(gen, 1);
}

async function shutdownAndQuit(): Promise<void> {
  if (cleanupStarted) return;
  cleanupStarted = true;
  isQuitting = true;
  if (updateCheckTimer) {
    clearInterval(updateCheckTimer);
    updateCheckTimer = null;
  }
  try {
    await stopCloudflareTransfer();
  } catch {
    // ignore cleanup failure
  }
  try {
    await stopShareSessionFlow();
  } catch {
    // ignore cleanup failure
  }
  try {
    await tunnel.stop();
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

  ipcMain.handle("pi:removeRecentWorkspace", (_e, dir: string) => {
    config.removeRecentWorkspace(dir);
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:togglePinWorkspace", (_e, dir: string) => {
    config.togglePinWorkspace(dir);
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setRememberWorkspaceBoundary", (_e, remember: boolean) => {
    config.setRememberWorkspaceBoundary(Boolean(remember));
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

  ipcMain.handle("pi:setTunnelProvider", async (_e, provider: TunnelProvider) => {
    const valid: TunnelProvider[] = ["auto", "ngrok", "cloudflare", "ssh", "tailscale", "local"];
    const next: TunnelProvider = valid.includes(provider) ? provider : "auto";
    const changed = next !== config.tunnelProvider;
    config.setTunnelProvider(next);
    if (changed && (tunnelState === "live" || tunnelState === "starting")) {
      await stopFunnelFlow();
      if (next !== "local") {
        void startFunnelFlow();
      }
    }
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setNgrokConfig", async (_e, authToken: string, domain: string) => {
    config.setNgrokConfig(String(authToken ?? ""), String(domain ?? ""));
    if (tunnelState === "live" && activeTunnelProvider === "ngrok") {
      await stopFunnelFlow();
      void startFunnelFlow();
    }
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setTheme", (_e, theme: ThemeMode) => {
    config.setTheme(theme);
    nativeTheme.themeSource = theme;
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setUiStyle", (_e, style: UiStyle) => {
    const valid: UiStyle[] = ["material", "swiss-cli", "powerline", "linux-tui"];
    config.setUiStyle(valid.includes(style) ? style : "material");
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:startFunnel", () => startFunnelFlow());
  ipcMain.handle("pi:stopFunnel", () => stopFunnelFlow());

  ipcMain.handle("pi:newSession", (_e, agentId?: string) => {
    mcpServer.resetSession(agentId ? String(agentId) : undefined);
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:closeAgent", (_e, agentId: string) => {
    mcpServer.closeAgent(String(agentId || ""));
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:exportTranscript", async () => {
    const activities = mcpServer.listActivities();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 16);
    const defaultPath = path.join(os.homedir(), "Downloads", `pi-mcp-transcript-${stamp}.md`);
    const dlgOpts: Electron.SaveDialogOptions = {
      title: "Export Session Transcript",
      defaultPath,
      filters: [
        { name: "Markdown", extensions: ["md"] },
        { name: "JSON", extensions: ["json"] },
      ],
    };
    const res = mainWindow
      ? await dialog.showSaveDialog(mainWindow, dlgOpts)
      : await dialog.showSaveDialog(dlgOpts);
    if (res.canceled || !res.filePath) {
      return { ok: false, count: 0 };
    }
    try {
      const savePath = res.filePath;
      if (/\.json$/i.test(savePath)) {
        const ordered = [...activities].reverse();
        const payload = {
          exportedAt: new Date().toISOString(),
          hostname: os.hostname(),
          version: app.getVersion(),
          workspace: config.rootDir,
          count: ordered.length,
          activities: ordered,
        };
        fs.writeFileSync(savePath, JSON.stringify(payload, null, 2), "utf-8");
      } else {
        const md = formatTranscriptMarkdown(activities, {
          hostname: os.hostname(),
          version: app.getVersion(),
          workspace: config.rootDir,
        });
        fs.writeFileSync(savePath, md, "utf-8");
      }
      return { ok: true, path: savePath, count: activities.length };
    } catch (err) {
      return {
        ok: false,
        count: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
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

  ipcMain.handle("pi:toggleMuteSkill", (_e, name: string) => {
    config.toggleMuteSkill(name);
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setCustomHook", (_e, text: string) => {
    config.setCustomHook(String(text ?? ""));
    emitState();
    return buildState();
  });

  ipcMain.handle(
    "pi:setDirectiveToggles",
    (
      _e,
      patch: Partial<
        Pick<
          InstructionsConfig,
          "includeGlobalGeminiMd" | "includeWorkspaceAgentsMd" | "includeJournalSummary"
        >
      >,
    ) => {
      config.setDirectiveToggles(patch || {});
      emitState();
      return buildState();
    },
  );

  ipcMain.handle("pi:pickInstructionFile", async () => {
    if (!mainWindow) return buildState();
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Attach Instruction Markdown File",
      defaultPath: config.rootDir,
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "Markdown & Text", extensions: ["md", "txt", "markdown"] },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    if (!res.canceled && res.filePaths.length > 0) {
      for (const fp of res.filePaths) {
        config.addInstructionFile(fp);
      }
      emitState();
    }
    return buildState();
  });

  ipcMain.handle("pi:removeInstructionFile", (_e, filePath: string) => {
    config.removeInstructionFile(filePath);
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:previewEstablishPayload", () => {
    return mcpServer.toolset.previewEstablishPayload(mcpServer.workspaceEpoch);
  });

  ipcMain.handle("pi:killBackgroundTask", (_e, id: string) => {
    mcpServer.toolset.killTaskById(String(id || ""));
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:revokeAllowedDir", (_e, dir: string, agentId?: string) => {
    mcpServer.revokeAllowedDir(String(dir || ""), agentId ? String(agentId) : undefined);
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:openFolder", async (_e, dirPath: string) => {
    if (dirPath) await shell.openPath(String(dirPath));
  });

  ipcMain.handle("pi:openFile", async (_e, filePath: string) => {
    if (filePath) await shell.openPath(String(filePath));
  });

  ipcMain.handle("pi:openLogsFolder", async () => {
    await shell.openPath(recorder.logsDir);
  });

  ipcMain.handle("pi:copyText", (_e, text: string) => {
    clipboard.writeText(String(text || ""));
  });

  ipcMain.handle("pi:setRole", async (_e, role: DeviceRole) => {
    config.setRole(role);
    await syncTailnetListener();
    if (config.role === "controller") {
      await stopShareSessionFlow();
      void discoverTailnetDevices().then(() => emitState());
    } else if (config.persistLanShare) {
      await syncPersistentLanListener();
    }
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setTailnetAccess", async (_e, enabled: boolean) => {
    config.setTailnetAccessEnabled(Boolean(enabled));
    await syncTailnetListener();
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:discoverDevices", async () => {
    await discoverTailnetDevices();
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:selectDevice", (_e, deviceId: string) => {
    config.setActiveDeviceId(String(deviceId || "local"));
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:removeDevice", (_e, deviceId: string) => {
    const id = String(deviceId || "");
    mcpServer.deviceRegistry.removeDevice(id);
    config.removeSavedDevice(id);
    if (config.activeDeviceId === id) {
      config.setActiveDeviceId("local");
    }
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:claimPairingCode", async (_e, code: string) => {
    try {
      const { device, reachable } = await mcpServer.claimPairingCode(String(code || "").trim());
      emitState();
      return {
        ok: true,
        state: buildState(),
        message: reachable
          ? `Paired ${device.name} (${device.transport}).`
          : `Saved ${device.name}, but it could not be reached right now.`,
      };
    } catch (err) {
      return {
        ok: false,
        state: buildState(),
        message: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle("pi:startShareSession", async (_e, transport: "lan" | "cloudflare") => {
    await startShareSessionFlow(transport === "cloudflare" ? "cloudflare" : "lan");
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:stopShareSession", async () => {
    await stopShareSessionFlow();
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setPersistLanShare", async (_e, enabled: boolean) => {
    config.setPersistLanShare(Boolean(enabled));
    if (config.role === "node" && config.persistLanShare) {
      await startShareSessionFlow("lan");
    } else if (shareSession.active && shareSession.transport === "lan" && !shareSession.expiresAt) {
      await stopShareSessionFlow();
    }
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setCloudflareTransfer", async (_e, enabled: boolean) => {
    const next = Boolean(enabled);
    config.setCloudflareTransferEnabled(next);
    if (next && !config.tmpfilesTransferEnabled) {
      startCloudflareTransferLoop();
    } else {
      await stopCloudflareTransfer();
    }
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setTmpfilesTransfer", async (_e, enabled: boolean) => {
    const next = Boolean(enabled);
    config.setTmpfilesTransferEnabled(next);
    if (next) {
      await stopCloudflareTransfer();
    } else if (config.cloudflareTransferEnabled) {
      startCloudflareTransferLoop();
    }
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setTmpfilesEncrypt", (_e, enabled: boolean) => {
    config.setTmpfilesEncryptEnabled(Boolean(enabled));
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:setUpdateChannel", async (_e, channel: UpdateChannel) => {
    if (updateState.status === "downloading") {
      return buildState();
    }
    config.setUpdateChannel(channel);
    const gen = ++updateCheckGen;
    updateState = { ...updateState, channel: config.updateChannel, status: "checking", error: "", message: "" };
    emitState();
    const res = await checkUpstreamUpdate(app.getVersion(), config.updateChannel, installMode);
    if (gen !== updateCheckGen || updateState.status === "downloading") {
      return buildState();
    }
    updateState = res;
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:checkForUpdates", async () => {
    if (updateState.status === "downloading") {
      return buildState();
    }
    const gen = ++updateCheckGen;
    updateState = { ...updateState, channel: config.updateChannel, status: "checking", error: "", message: "" };
    emitState();
    const res = await checkUpstreamUpdate(app.getVersion(), config.updateChannel, installMode);
    if (gen !== updateCheckGen || updateState.status === "downloading") {
      return buildState();
    }
    updateState = res;
    emitState();
    return buildState();
  });

  ipcMain.handle("pi:applyUpdate", async () => {
    if (updateState.status === "downloaded" && updateState.downloadedPath) {
      shell.showItemInFolder(updateState.downloadedPath);
      return buildState();
    }
    if (updateState.status !== "available" || !updateState.assetUrl) {
      return buildState();
    }
    updateState = { ...updateState, status: "downloading", progress: 0, error: "", message: "" };
    emitState();
    try {
      const res = await downloadAndApplyUpdate(
        updateState,
        () => shutdownAndQuit(),
        (pct) => {
          updateState = { ...updateState, status: "downloading", progress: pct };
          emitState();
        },
      );
      if (!res.started) {
        updateState = {
          ...updateState,
          status: "downloaded",
          progress: 100,
          downloadedPath: res.downloadedPath,
          message: res.message,
        };
        emitState();
      }
    } catch (err) {
      updateState = {
        ...updateState,
        status: "error",
        progress: 0,
        error: err instanceof Error ? err.message : String(err),
      };
      emitState();
    }
    return buildState();
  });

  ipcMain.handle("pi:quitApp", () => {
    void shutdownAndQuit();
  });
}

if (process.platform === "linux") {
  app.commandLine.appendSwitch("ozone-platform-hint", "auto");
  if (process.env.XDG_SESSION_TYPE === "wayland" || process.env.WAYLAND_DISPLAY) {
    app.commandLine.appendSwitch("enable-features", "WebRTCPipeWireCapturer");
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showAndFocusWindow();
  });

  app.whenReady().then(async () => {
    if (process.platform === "win32") {
      app.setAppUserModelId("io.github.kanaya23.pimcp");
    }
    nativeTheme.themeSource = config.theme;
    nativeTheme.on("updated", () => emitState());

    registerIpcHandlers();
    mcpServer.deviceRegistry.loadSavedDevices(config.savedDevices);
    await mcpServer.start();
    await syncTailnetListener();
    if (config.role === "controller") {
      void discoverTailnetDevices().then(() => emitState());
    } else if (config.persistLanShare) {
      void syncPersistentLanListener().then(() => emitState());
    }
    const runBackgroundUpdateCheck = (): void => {
      if (cleanupStarted || updateState.status === "downloading") return;
      const gen = ++updateCheckGen;
      void checkUpstreamUpdate(app.getVersion(), config.updateChannel, installMode).then((res) => {
        if (cleanupStarted || gen !== updateCheckGen || updateState.status === "downloading") return;
        updateState = res;
        emitState();
      });
    };
    runBackgroundUpdateCheck();
    updateCheckTimer = setInterval(runBackgroundUpdateCheck, 6 * 60 * 60 * 1000);
    updateCheckTimer.unref?.();
    createTray();
    createWindow();

    if (!NO_FUNNEL && config.autoStartFunnel) {
      void startFunnelFlow();
    }
    if (config.cloudflareTransferEnabled && !config.tmpfilesTransferEnabled) {
      startCloudflareTransferLoop();
    }
  });

  app.on("before-quit", (e) => {
    if (!cleanupStarted) {
      e.preventDefault();
      void shutdownAndQuit();
    }
  });

  app.on("window-all-closed", () => {
    if (!shouldHideToTrayOnClose()) {
      void shutdownAndQuit();
    }
  });

  process.on("SIGINT", () => void shutdownAndQuit());
  process.on("SIGTERM", () => void shutdownAndQuit());
}
