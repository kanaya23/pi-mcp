import type {
  ActivityEntry,
  AgentSessionSummary,
  ApprovalRequest,
  DevicePeer,
  DeviceRole,
  InstructionSourceSummary,
  MediatorState,
  PiMcpApi,
  RunningTaskSummary,
  SecurityMode,
  SkillSummary,
  ThemeMode,
  TunnelProvider,
  UiStyle,
  UpdateChannel,
} from "../shared/types.js";

declare global {
  interface Window {
    piMcp: PiMcpApi;
  }
}

const SECURITY_DESCRIPTIONS: Record<SecurityMode, string> = {
  turbo: "Auto-runs all tool calls without pausing for confirmation.",
  "turbo-guarded":
    "Auto-runs safe actions. Pauses for destructive commands or out-of-workspace writes.",
  "request-review":
    "Auto-runs workspace reads. Pauses for write, edit, bash, and screenshot.",
};

const HOOK_PRESETS: Record<string, string> = {
  ps51: [
    "- Target shell is Windows PowerShell 5.1: use `;` instead of `&&`/`||` inside PowerShell blocks.",
    "- Prefer single targeted disk/file scans over parallel contending scans on the same drive.",
    "- Pass `elevated: true` on `bash` when Administrator privileges (e.g. NTFS MFT) are required.",
  ].join("\n"),
  bash: [
    "- Target shell is native Linux Bash: use single-quoted heredocs (`python3 - << 'EOF'`) for multi-line scripts.",
    "- Prefer targeted `rg` / `find` / `git` CLI commands over broad recursive scans.",
    "- Pass `elevated: true` on `bash` when root (`pkexec`/`sudo`) privileges are required.",
  ].join("\n"),
  coding: [
    "- Always inspect `git status` before modifying code and keep edits minimal and atomic.",
    "- Prefer `read` + multi-hunk `edit` over rewriting whole files with `write`.",
    "- Run existing unit tests after every change and report exact pass/fail output.",
  ].join("\n"),
  re: [
    "- Load `/reverse-engineer-anything`, `/cheat-engine`, or `/anti-mockup-porting` before inspecting binaries.",
    "- Never guess offsets or behavior; cite verified addresses, logs, or disassembly.",
  ].join("\n"),
  cleanup: [
    "- Always analyze and report sizes first; never delete user files without explicit confirmation.",
    "- Verify NTFS junctions/symlinks before recommending removal of any offload or backup directory.",
  ].join("\n"),
  clear: "",
};

let currentState: MediatorState | null = null;
let activeTab: "activity" | "skills" | "instructions" | "devices" | "share" = "activity";
let selectedAgentId: string | null = null;
let revealSecrets = false;
let skillFilter = "";
let activityErrorsOnly = false;
let activityDeviceFilter = "all";
let activityDirty = false;
const expandedTuiArgsIds = new Set<string>();
let tuiHasRendered = false;
const buttonFlashState = new WeakMap<
  HTMLButtonElement,
  { orig: string; timer: ReturnType<typeof setTimeout> }
>();
let hookSaveTimer: number | null = null;
let currentModalSkillCmd = "";
let currentModalFilePath = "";

const el = {
  workspaceBtn: document.getElementById("workspace-btn") as HTMLButtonElement,
  workspaceLabel: document.getElementById("workspace-label") as HTMLSpanElement,
  workspaceMenu: document.getElementById("workspace-menu") as HTMLDivElement,
  boundaryBtn: document.getElementById("boundary-btn") as HTMLButtonElement,
  boundaryLabel: document.getElementById("boundary-label") as HTMLSpanElement,
  funnelBtn: document.getElementById("funnel-btn") as HTMLButtonElement,
  funnelBtnLabel: document.getElementById("funnel-btn-label") as HTMLSpanElement,
  funnelSpinner: document.getElementById("funnel-spinner") as HTMLSpanElement,
  updateBtn: document.getElementById("update-btn") as HTMLButtonElement,
  settingsBtn: document.getElementById("settings-btn") as HTMLButtonElement,
  errorBanner: document.getElementById("error-banner") as HTMLDivElement,
  errorBannerText: document.getElementById("error-banner-text") as HTMLSpanElement,
  errorNgrokBtn: document.getElementById("error-ngrok-btn") as HTMLButtonElement,
  errorSshBtn: document.getElementById("error-ssh-btn") as HTMLButtonElement,
  errorRetryBtn: document.getElementById("error-retry-btn") as HTMLButtonElement,
  liveUrlBar: document.getElementById("live-url-bar") as HTMLDivElement,
  liveUrlProvider: document.getElementById("live-url-provider") as HTMLSpanElement,
  liveUrlText: document.getElementById("live-url-text") as HTMLElement,
  liveUrlCopyBtn: document.getElementById("live-url-copy-btn") as HTMLButtonElement,
  securitySummary: document.getElementById("security-summary") as HTMLParagraphElement,
  approvalSection: document.getElementById("approval-section") as HTMLElement,
  tasksStrip: document.getElementById("tasks-strip") as HTMLElement,
  grantsStrip: document.getElementById("grants-strip") as HTMLElement,
  agentTabsBar: document.getElementById("agent-tabs-bar") as HTMLElement,
  tabActivity: document.getElementById("tab-activity") as HTMLButtonElement,
  tabSkills: document.getElementById("tab-skills") as HTMLButtonElement,
  tabInstructions: document.getElementById("tab-instructions") as HTMLButtonElement,
  tabDevices: document.getElementById("tab-devices") as HTMLButtonElement,
  tabShare: document.getElementById("tab-share") as HTMLButtonElement,
  panelActivity: document.getElementById("panel-activity") as HTMLElement,
  panelSkills: document.getElementById("panel-skills") as HTMLElement,
  panelInstructions: document.getElementById("panel-instructions") as HTMLElement,
  panelDevices: document.getElementById("panel-devices") as HTMLElement,
  panelShare: document.getElementById("panel-share") as HTMLElement,
  skillsCount: document.getElementById("skills-count") as HTMLSpanElement,
  devicesCount: document.getElementById("devices-count") as HTMLSpanElement,
  activityDeviceFilter: document.getElementById("activity-device-filter") as HTMLSelectElement,
  activityErrorsBtn: document.getElementById("activity-errors-btn") as HTMLButtonElement,
  exportTranscriptBtn: document.getElementById("export-transcript-btn") as HTMLButtonElement,
  newSessionBtn: document.getElementById("new-session-btn") as HTMLButtonElement,
  skillSearchInput: document.getElementById("skill-search-input") as HTMLInputElement,
  previewEstablishBtn: document.getElementById("preview-establish-btn") as HTMLButtonElement,
  pairCodeToggleBtn: document.getElementById("pair-code-toggle-btn") as HTMLButtonElement,
  pairInlineBar: document.getElementById("pair-inline-bar") as HTMLDivElement,
  pairCodeInput: document.getElementById("pair-code-input") as HTMLInputElement,
  pairCodeSubmitBtn: document.getElementById("pair-code-submit-btn") as HTMLButtonElement,
  pairCodeStatus: document.getElementById("pair-code-status") as HTMLSpanElement,
  copyPairUrlBtn: document.getElementById("copy-pair-url-btn") as HTMLButtonElement,
  discoverDevicesBtn: document.getElementById("discover-devices-btn") as HTMLButtonElement,
  activeDeviceBanner: document.getElementById("active-device-banner") as HTMLDivElement,
  activeDeviceText: document.getElementById("active-device-text") as HTMLSpanElement,
  activeDeviceSelect: document.getElementById("active-device-select") as HTMLSelectElement,
  activeDeviceResetBtn: document.getElementById("active-device-reset-btn") as HTMLButtonElement,
  devicesList: document.getElementById("devices-list") as HTMLDivElement,
  shareStatusTag: document.getElementById("share-status-tag") as HTMLSpanElement,
  shareLanBtn: document.getElementById("share-lan-btn") as HTMLButtonElement,
  shareCfBtn: document.getElementById("share-cf-btn") as HTMLButtonElement,
  shareStopBtn: document.getElementById("share-stop-btn") as HTMLButtonElement,
  optPersistLan: document.getElementById("opt-persist-lan") as HTMLInputElement,
  shareErrorText: document.getElementById("share-error-text") as HTMLDivElement,
  shareQrBox: document.getElementById("share-qr-box") as HTMLDivElement,
  shareQrSvg: document.getElementById("share-qr-svg") as HTMLDivElement,
  shareUrlText: document.getElementById("share-url-text") as HTMLElement,
  shareCopyPayloadBtn: document.getElementById("share-copy-payload-btn") as HTMLButtonElement,
  shareExpiryText: document.getElementById("share-expiry-text") as HTMLSpanElement,
  optTailnetRow: document.getElementById("opt-tailnet-row") as HTMLLabelElement,
  optTailnetAccess: document.getElementById("opt-tailnet-access") as HTMLInputElement,
  activityList: document.getElementById("activity-list") as HTMLDivElement,
  skillsList: document.getElementById("skills-list") as HTMLDivElement,
  customHookInput: document.getElementById("custom-hook-input") as HTMLTextAreaElement,
  hookMeta: document.getElementById("hook-meta") as HTMLSpanElement,
  attachMdBtn: document.getElementById("attach-md-btn") as HTMLButtonElement,
  directivesList: document.getElementById("directives-list") as HTMLDivElement,
  settingsDialog: document.getElementById("settings-dialog") as HTMLDialogElement,
  settingsCloseBtn: document.getElementById("settings-close-btn") as HTMLButtonElement,
  settingsDoneBtn: document.getElementById("settings-done-btn") as HTMLButtonElement,
  toggleSecretsBtn: document.getElementById("toggle-secrets-btn") as HTMLButtonElement,
  openLogsBtn: document.getElementById("open-logs-btn") as HTMLButtonElement,
  rearmEstablishBtn: document.getElementById("rearm-establish-btn") as HTMLButtonElement,
  optGlobalSkills: document.getElementById("opt-global-skills") as HTMLInputElement,
  optAutoFunnel: document.getElementById("opt-auto-funnel") as HTMLInputElement,
  optTmpfilesTransfer: document.getElementById("opt-tmpfiles-transfer") as HTMLInputElement,
  optTmpfilesEncryptRow: document.getElementById("opt-tmpfiles-encrypt-row") as HTMLLabelElement,
  optTmpfilesEncrypt: document.getElementById("opt-tmpfiles-encrypt") as HTMLInputElement,
  optCloudflareTransferRow: document.getElementById("opt-cloudflare-transfer-row") as HTMLLabelElement,
  optCloudflareTransfer: document.getElementById("opt-cloudflare-transfer") as HTMLInputElement,
  cfTransferStatus: document.getElementById("cf-transfer-status") as HTMLDivElement,
  ngrokSettingsBox: document.getElementById("ngrok-settings-box") as HTMLDivElement,
  ngrokLocalBadge: document.getElementById("ngrok-local-badge") as HTMLSpanElement,
  ngrokTokenInput: document.getElementById("ngrok-token-input") as HTMLInputElement,
  ngrokDomainInput: document.getElementById("ngrok-domain-input") as HTMLInputElement,
  ngrokSaveBtn: document.getElementById("ngrok-save-btn") as HTMLButtonElement,
  optRememberBoundary: document.getElementById("opt-remember-boundary") as HTMLInputElement,
  updateVersionLabel: document.getElementById("update-version-label") as HTMLSpanElement,
  updateStatusText: document.getElementById("update-status-text") as HTMLSpanElement,
  updateCheckBtn: document.getElementById("update-check-btn") as HTMLButtonElement,
  updateApplyBtn: document.getElementById("update-apply-btn") as HTMLButtonElement,
  quitAppBtn: document.getElementById("quit-app-btn") as HTMLButtonElement,
  connUrl: document.getElementById("conn-url") as HTMLElement,
  connProviderLabel: document.getElementById("conn-provider-label") as HTMLSpanElement,
  connClientId: document.getElementById("conn-client-id") as HTMLElement,
  connClientSecret: document.getElementById("conn-client-secret") as HTMLElement,
  connAdminPw: document.getElementById("conn-admin-pw") as HTMLElement,
  connBearer: document.getElementById("conn-bearer") as HTMLElement,
  skillDialog: document.getElementById("skill-dialog") as HTMLDialogElement,
  skillDialogTitle: document.getElementById("skill-dialog-title") as HTMLHeadingElement,
  skillDialogMeta: document.getElementById("skill-dialog-meta") as HTMLParagraphElement,
  skillDialogBody: document.getElementById("skill-dialog-body") as HTMLPreElement,
  skillCopyCmdBtn: document.getElementById("skill-copy-cmd-btn") as HTMLButtonElement,
  skillCopyBodyBtn: document.getElementById("skill-copy-body-btn") as HTMLButtonElement,
  skillOpenFileBtn: document.getElementById("skill-open-file-btn") as HTMLButtonElement,
  skillCloseBtn: document.getElementById("skill-close-btn") as HTMLButtonElement,
};

function folderBasename(dirPath: string): string {
  const clean = dirPath.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || dirPath;
}

function formatTuiPath(dirPath: string): string {
  const normalized = dirPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const winHome = normalized.match(/^[A-Za-z]:\/Users\/[^/]+(\/.*)?$/i);
  if (winHome) return `~${winHome[1] || ""}`;
  const unixHome = normalized.match(/^\/(?:home|Users)\/[^/]+(\/.*)?$/);
  if (unixHome) return `~${unixHome[1] || ""}`;
  return normalized || "~";
}

function extractTuiCommand(act: ActivityEntry): string {
  try {
    const parsed = JSON.parse(act.argsJson || "{}") as Record<string, unknown>;
    if (act.toolName === "bash") {
      if (Array.isArray(parsed.commands) && parsed.commands.length > 0) {
        return parsed.commands.map((c) => String(c)).join(" && ");
      }
      if (typeof parsed.command === "string" && parsed.command.trim()) {
        return parsed.command;
      }
    }
    if (act.toolName === "grep" && typeof parsed.pattern === "string") {
      const target = typeof parsed.path === "string" ? ` ${parsed.path}` : "";
      return `rg ${JSON.stringify(parsed.pattern)}${target}`;
    }
    if ((act.toolName === "read" || act.toolName === "write" || act.toolName === "edit") && typeof parsed.path === "string") {
      return `${act.toolName} ${parsed.path}`;
    }
  } catch {
    // fallback to summary
  }
  return act.summary ? `${act.toolName} ${act.summary}` : act.toolName;
}

const MAX_TUI_HIGHLIGHTED_LINES = 400;

function appendTuiStdout(pre: HTMLElement, text: string, outcome: ActivityEntry["outcome"]): void {
  const lines = text.split(/\r?\n/);
  const isDiff = lines.some((l) => l.startsWith("@@ ")) || (lines.some((l) => l.startsWith("--- ")) && lines.some((l) => l.startsWith("+++ ")));
  if (!isDiff && outcome !== "error" && outcome !== "denied" && outcome !== "blocked") {
    pre.textContent = text;
    return;
  }
  const frag = document.createDocumentFragment();
  const limit = Math.min(lines.length, MAX_TUI_HIGHLIGHTED_LINES);
  for (let idx = 0; idx < limit; idx++) {
    const line = lines[idx];
    const span = document.createElement("span");
    if (isDiff) {
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) {
        span.className = "lt-c-blue";
      } else if (line.startsWith("+")) {
        span.className = "lt-c-green";
      } else if (line.startsWith("-")) {
        span.className = "lt-c-red";
      }
    } else if (outcome === "error") {
      span.className = "lt-c-red";
    } else if (outcome === "denied" || outcome === "blocked") {
      span.className = "lt-c-amber";
    }
    span.textContent = idx < lines.length - 1 ? `${line}\n` : line;
    frag.appendChild(span);
  }
  if (lines.length > MAX_TUI_HIGHLIGHTED_LINES) {
    frag.appendChild(document.createTextNode(lines.slice(MAX_TUI_HIGHLIGHTED_LINES).join("\n")));
  }
  pre.appendChild(frag);
}

function normKey(p: string): string {
  return p.replace(/[\\/]+$/, "").toLowerCase();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function flashButtonLabel(btn: HTMLButtonElement, tempText: string): void {
  const existing = buttonFlashState.get(btn);
  const orig = existing ? existing.orig : (btn.textContent || "");
  if (existing) {
    clearTimeout(existing.timer);
  }
  btn.textContent = tempText;
  const timer = setTimeout(() => {
    btn.textContent = orig;
    buttonFlashState.delete(btn);
  }, 1100);
  buttonFlashState.set(btn, { orig, timer });
}

function maskSecret(val: string): string {
  if (revealSecrets || val.length <= 6) return val;
  return `${val.slice(0, 4)}${"*".repeat(Math.min(12, Math.max(4, val.length - 4)))}`;
}

function renderWorkspaceMenu(state: MediatorState): void {
  el.workspaceMenu.innerHTML = "";
  const activeKey = normKey(state.rootDir);
  const pinnedSet = new Set(state.pinnedWorkspaces.map((d) => normKey(d)));

  for (const dir of state.recentWorkspaces) {
    const dirKey = normKey(dir);
    const isActive = dirKey === activeKey;
    const isPinned = pinnedSet.has(dirKey);

    const row = document.createElement("div");
    row.className = `popover-row${isActive ? " is-active" : ""}`;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "popover-item";
    btn.setAttribute("role", "menuitem");

    const title = document.createElement("span");
    title.className = "popover-item-title";
    title.textContent = folderBasename(dir);

    const sub = document.createElement("span");
    sub.className = "popover-item-sub";
    sub.textContent = dir;

    btn.append(title, sub);
    btn.addEventListener("click", async () => {
      el.workspaceMenu.hidden = true;
      el.workspaceBtn.setAttribute("aria-expanded", "false");
      render(await window.piMcp.setWorkspace(dir));
    });

    const rowActions = document.createElement("div");
    rowActions.className = "popover-row-actions";

    const pinBtn = document.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = `mini-icon-btn${isPinned ? " is-pinned" : ""}`;
    pinBtn.title = isPinned ? "Unpin workspace" : "Pin workspace";
    pinBtn.setAttribute("aria-label", pinBtn.title);
    pinBtn.textContent = isPinned ? "\u2605" : "\u2606";
    pinBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      render(await window.piMcp.togglePinWorkspace(dir));
    });

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "mini-icon-btn";
    openBtn.title = "Open in Explorer";
    openBtn.setAttribute("aria-label", "Open in Explorer");
    openBtn.textContent = "\u2197";
    openBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      await window.piMcp.openFolder(dir);
    });

    rowActions.append(pinBtn, openBtn);

    if (!isActive) {
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "mini-icon-btn danger";
      rmBtn.title = "Remove from menu (keeps folder on disk)";
      rmBtn.setAttribute("aria-label", "Remove workspace from menu");
      rmBtn.textContent = "\u00d7";
      rmBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        render(await window.piMcp.removeRecentWorkspace(dir));
      });
      rowActions.append(rmBtn);
    }

    row.append(btn, rowActions);
    el.workspaceMenu.appendChild(row);
  }

  const div = document.createElement("div");
  div.className = "popover-divider";
  el.workspaceMenu.appendChild(div);

  const browseBtn = document.createElement("button");
  browseBtn.type = "button";
  browseBtn.className = "popover-item";
  browseBtn.setAttribute("role", "menuitem");
  const browseTitle = document.createElement("span");
  browseTitle.className = "popover-item-title";
  browseTitle.textContent = "Browse folder...";
  browseBtn.appendChild(browseTitle);
  browseBtn.addEventListener("click", async () => {
    el.workspaceMenu.hidden = true;
    el.workspaceBtn.setAttribute("aria-expanded", "false");
    render(await window.piMcp.pickWorkspace());
  });
  el.workspaceMenu.appendChild(browseBtn);
}

function renderApprovals(approvals: ApprovalRequest[]): void {
  if (approvals.length === 0) {
    el.approvalSection.hidden = true;
    el.approvalSection.innerHTML = "";
    return;
  }

  el.approvalSection.hidden = false;
  const existingIds = new Set(
    Array.from(el.approvalSection.querySelectorAll<HTMLElement>(".approval-card")).map(
      (c) => c.dataset.approvalId || "",
    ),
  );
  const incomingIds = new Set(approvals.map((a) => a.id));

  // Only rebuild DOM if the set of pending approvals changed so typing a denial note isn't interrupted
  const sameSet =
    existingIds.size === incomingIds.size &&
    Array.from(incomingIds).every((id) => existingIds.has(id));
  if (sameSet) {
    updateApprovalTimers(approvals);
    return;
  }

  el.approvalSection.innerHTML = "";
  for (const req of approvals) {
    const card = document.createElement("article");
    card.className = "approval-card";
    card.dataset.approvalId = req.id;

    const head = document.createElement("div");
    head.className = "approval-head";

    const titleGroup = document.createElement("div");
    titleGroup.className = "approval-title-group";

    const badge = document.createElement("span");
    badge.className = `risk-tag ${req.riskLevel}`;
    badge.textContent = req.riskLevel === "destructive" ? "Destructive" : "Review required";

    const reason = document.createElement("span");
    reason.className = "approval-reason";
    reason.textContent = `${req.toolName}: ${req.reason}`;

    if (!selectedAgentId && (req.agentName || req.agentId)) {
      const agBadge = document.createElement("span");
      agBadge.className = "agent-badge";
      agBadge.textContent = req.agentName || req.agentId || "";
      agBadge.title = req.agentId || "";
      titleGroup.append(agBadge);
    }
    titleGroup.append(badge, reason);

    const timer = document.createElement("span");
    timer.className = "approval-timer";
    timer.dataset.timerId = req.id;
    head.append(titleGroup, timer);

    const pre = document.createElement("pre");
    pre.className = "code-preview";
    pre.textContent = req.summary.length > 0 && req.toolName === "bash" ? req.summary : req.argsPreview;

    const track = document.createElement("div");
    track.className = "progress-track";
    const fill = document.createElement("div");
    fill.className = "progress-fill";
    fill.dataset.fillId = req.id;
    track.appendChild(fill);

    const actions = document.createElement("div");
    actions.className = "approval-actions";

    const noteInput = document.createElement("input");
    noteInput.type = "text";
    noteInput.className = "note-input";
    noteInput.placeholder = "Optional instruction on deny";
    noteInput.setAttribute("aria-label", "Optional instruction on deny");

    const denyBtn = document.createElement("button");
    denyBtn.type = "button";
    denyBtn.className = "danger-outlined-btn";
    denyBtn.textContent = "Deny";
    denyBtn.addEventListener("click", async () => {
      render(await window.piMcp.resolveApproval(req.id, false, noteInput.value));
    });

    const approveBtn = document.createElement("button");
    approveBtn.type = "button";
    approveBtn.className = "primary-cta";
    approveBtn.textContent = "Approve";
    approveBtn.addEventListener("click", async () => {
      render(await window.piMcp.resolveApproval(req.id, true));
    });

    if (req.allowScopeDir) {
      const allowFolderBtn = document.createElement("button");
      allowFolderBtn.type = "button";
      allowFolderBtn.className = "tonal-btn";
      allowFolderBtn.textContent = "Allow folder";
      allowFolderBtn.title = `Approve and allow ${req.allowScopeDir} for this session`;
      allowFolderBtn.addEventListener("click", async () => {
        render(await window.piMcp.resolveApproval(req.id, true, undefined, req.allowScopeDir));
      });
      actions.append(noteInput, denyBtn, allowFolderBtn, approveBtn);
    } else {
      actions.append(noteInput, denyBtn, approveBtn);
    }
    card.append(head, pre, track, actions);
    el.approvalSection.appendChild(card);
  }
  updateApprovalTimers(approvals);
}

function updateApprovalTimers(approvals: ApprovalRequest[]): void {
  const now = Date.now();
  for (const req of approvals) {
    const total = Math.max(1, req.expiresAt - req.createdAt);
    const remMs = Math.max(0, req.expiresAt - now);
    const remSec = Math.ceil(remMs / 1000);
    const pct = Math.max(0, Math.min(100, (remMs / total) * 100));

    const timerEl = el.approvalSection.querySelector<HTMLElement>(`[data-timer-id="${req.id}"]`);
    if (timerEl) timerEl.textContent = `${remSec}s`;

    const fillEl = el.approvalSection.querySelector<HTMLElement>(`[data-fill-id="${req.id}"]`);
    if (fillEl) fillEl.style.width = `${pct}%`;
  }
}

function renderRunningTasks(tasks: RunningTaskSummary[]): void {
  if (tasks.length === 0) {
    el.tasksStrip.hidden = true;
    el.tasksStrip.innerHTML = "";
    return;
  }
  el.tasksStrip.hidden = false;
  el.tasksStrip.innerHTML = "";
  const now = Date.now();
  for (const t of tasks) {
    const row = document.createElement("div");
    row.className = "task-pill-row";

    const info = document.createElement("div");
    info.className = "task-pill-info";

    const tag = document.createElement("span");
    tag.className = "act-tool";
    tag.textContent = t.id;

    if (!selectedAgentId && (t.agentName || t.agentId)) {
      const agBadge = document.createElement("span");
      agBadge.className = "agent-badge";
      agBadge.textContent = t.agentName || t.agentId || "";
      agBadge.title = t.agentId || "";
      info.appendChild(agBadge);
    }

    const cmd = document.createElement("span");
    cmd.className = "task-pill-cmd";
    cmd.textContent = t.command;
    cmd.title = `${t.command} (${t.cwd})`;

    const elapsed = document.createElement("span");
    elapsed.className = "approval-timer";
    elapsed.dataset.taskElapsedId = t.id;
    elapsed.textContent = `${Math.max(0, Math.floor((now - t.startedAt) / 1000))}s`;

    info.append(tag, cmd, elapsed);

    const killBtn = document.createElement("button");
    killBtn.type = "button";
    killBtn.className = "danger-outlined-btn";
    killBtn.textContent = "Kill";
    killBtn.addEventListener("click", async () => {
      render(await window.piMcp.killBackgroundTask(t.id));
    });

    row.append(info, killBtn);
    el.tasksStrip.appendChild(row);
  }
}

function updateRunningTaskTimers(tasks: RunningTaskSummary[]): void {
  const now = Date.now();
  for (const t of tasks) {
    const node = el.tasksStrip.querySelector<HTMLElement>(`[data-task-elapsed-id="${t.id}"]`);
    if (node) {
      node.textContent = `${Math.max(0, Math.floor((now - t.startedAt) / 1000))}s`;
    }
  }
}

function renderAllowedGrants(dirs: string[]): void {
  if (dirs.length === 0) {
    el.grantsStrip.hidden = true;
    el.grantsStrip.innerHTML = "";
    return;
  }
  el.grantsStrip.hidden = false;
  el.grantsStrip.innerHTML = "";
  for (const dir of dirs) {
    const chip = document.createElement("span");
    chip.className = "grant-chip";
    chip.title = `Session write/exec allowed in ${dir}`;

    const label = document.createElement("span");
    label.textContent = `Allowed: ${folderBasename(dir)}`;

    const revokeBtn = document.createElement("button");
    revokeBtn.type = "button";
    revokeBtn.setAttribute("aria-label", `Revoke folder access for ${dir}`);
    revokeBtn.textContent = "\u00d7";
    revokeBtn.addEventListener("click", async () => {
      render(await window.piMcp.revokeAllowedDir(dir, selectedAgentId || undefined));
    });

    chip.append(label, revokeBtn);
    el.grantsStrip.appendChild(chip);
  }
}

function getScopedApprovals(state: MediatorState): ApprovalRequest[] {
  return selectedAgentId
    ? state.pendingApprovals.filter((a) => a.agentId === selectedAgentId)
    : state.pendingApprovals;
}

function buildTuiCommandBlock(act: ActivityEntry, tuiCwd: string, sig: string): HTMLElement {
  const block = document.createElement("article");
  block.className = `lt-cmd-block outcome-${act.outcome}`;
  block.dataset.actId = act.id;
  block.dataset.sig = sig;

  const line = document.createElement("div");
  line.className = "lt-cmd-line";

  const prompt = document.createElement("div");
  prompt.className = "lt-cmd-prompt";

  const userHost = document.createElement("span");
  userHost.className = "lt-host";
  const agentLabel = act.agentName || act.agentId || "pi-mcp";
  const hostLabel =
    act.deviceId && act.deviceId !== "local"
      ? (act.deviceName || act.deviceId).replace(/\s+/g, "-").toLowerCase()
      : "linux";
  userHost.textContent = `${agentLabel}@${hostLabel}`;

  const colon = document.createElement("span");
  colon.className = "lt-sep";
  colon.textContent = ":";

  const cwdEl = document.createElement("span");
  cwdEl.className = "lt-cwd";
  cwdEl.textContent = tuiCwd;

  const sigil = document.createElement("span");
  sigil.className = "lt-sep";
  sigil.textContent = "$ ";

  const cmdEl = document.createElement("span");
  cmdEl.className = "lt-cmd";
  cmdEl.textContent = extractTuiCommand(act);

  prompt.append(userHost, colon, cwdEl, sigil, cmdEl);

  const right = document.createElement("div");
  right.className = "lt-cmd-right";

  const actions = document.createElement("span");
  actions.className = "lt-cmd-actions";

  const fullText = `${act.timestamp} ${act.toolName} (${act.outcome})\n$ ${extractTuiCommand(act)}\n${act.detail || ""}`;

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "lt-inline-link";
  copyBtn.textContent = "copy";
  copyBtn.addEventListener("click", async () => {
    await window.piMcp.copyText(fullText);
    flashButtonLabel(copyBtn, "copied");
  });

  const argsBtn = document.createElement("button");
  argsBtn.type = "button";
  argsBtn.className = "lt-inline-link";
  argsBtn.textContent = "args";

  actions.append(copyBtn, argsBtn);

  const meta = document.createElement("span");
  meta.className = "lt-meta";
  const durText = typeof act.durationMs === "number" ? `${act.durationMs}ms` : act.outcome;
  meta.textContent = durText;

  right.append(actions, meta);
  line.append(prompt, right);
  block.appendChild(line);

  if (act.detail) {
    const outPre = document.createElement("pre");
    outPre.className = "lt-stdout";
    appendTuiStdout(outPre, act.detail, act.outcome);
    block.appendChild(outPre);
  } else if (act.outcome === "pending") {
    const pend = document.createElement("div");
    pend.className = "lt-c-amber";
    pend.textContent = "running...";
    block.appendChild(pend);
  }

  const argsPre = document.createElement("pre");
  argsPre.className = "lt-args";
  argsPre.hidden = !expandedTuiArgsIds.has(act.id);
  argsPre.textContent = act.argsJson || "{}";
  argsBtn.addEventListener("click", () => {
    const nextHidden = !argsPre.hidden;
    argsPre.hidden = nextHidden;
    if (nextHidden) expandedTuiArgsIds.delete(act.id);
    else expandedTuiArgsIds.add(act.id);
  });
  block.appendChild(argsPre);

  return block;
}

function renderActivities(state: MediatorState): void {
  const activities = state.activities;
  const sessionEstablished = state.sessionEstablished;
  el.newSessionBtn.hidden = activeTab !== "activity" || (!sessionEstablished && activities.length === 0);
  el.exportTranscriptBtn.hidden = activeTab !== "activity" || activities.length === 0;
  el.activityErrorsBtn.hidden = activeTab !== "activity" || activities.length === 0;
  el.activityErrorsBtn.setAttribute("aria-pressed", String(activityErrorsOnly));

  const isController = state.role === "controller";
  el.activityDeviceFilter.hidden = activeTab !== "activity" || !isController;
  if (activeTab !== "activity") {
    activityDirty = true;
    return;
  }
  activityDirty = false;
  if (isController) {
    const knownDevices = new Map<string, string>();
    knownDevices.set("local", "This PC");
    for (const d of state.devices) {
      knownDevices.set(d.id, d.name);
    }
    for (const a of activities) {
      if (a.deviceId && !knownDevices.has(a.deviceId)) {
        knownDevices.set(a.deviceId, a.deviceName || a.deviceId);
      }
    }
    if (activityDeviceFilter !== "all" && !knownDevices.has(activityDeviceFilter)) {
      activityDeviceFilter = "all";
    }
    const desiredValues = ["all", ...Array.from(knownDevices.keys())];
    const currentValues = Array.from(el.activityDeviceFilter.options).map((o) => o.value);
    if (desiredValues.join("|") !== currentValues.join("|")) {
      el.activityDeviceFilter.innerHTML = "";
      const allOpt = document.createElement("option");
      allOpt.value = "all";
      allOpt.textContent = "All devices";
      el.activityDeviceFilter.appendChild(allOpt);
      for (const [id, name] of knownDevices.entries()) {
        const opt = document.createElement("option");
        opt.value = id;
        opt.textContent = name;
        el.activityDeviceFilter.appendChild(opt);
      }
    }
    el.activityDeviceFilter.value = activityDeviceFilter;
  }

  let visible = activityErrorsOnly
    ? activities.filter((a) => a.outcome === "error" || a.outcome === "denied" || a.outcome === "blocked")
    : activities;
  if (isController && activityDeviceFilter !== "all") {
    visible = visible.filter((a) => (a.deviceId || "local") === activityDeviceFilter);
  }
  if (selectedAgentId) {
    visible = visible.filter((a) => a.agentId === selectedAgentId);
  }

  if (visible.length === 0) {
    if (state.uiStyle === "linux-tui") {
      const tuiPath = formatTuiPath(state.rootDir);
      el.activityList.innerHTML = "";
      const empty = document.createElement("div");
      empty.className = "lt-empty";
      empty.textContent = activities.length === 0 ? "ready. waiting for tool calls..." : "no matching output";
      const idle = document.createElement("div");
      idle.className = "lt-idle-prompt";
      idle.innerHTML = `<span class="lt-host">pi-mcp@linux</span><span class="lt-sep">:</span><span class="lt-cwd"></span><span class="lt-sep">$</span><span class="lt-cursor" aria-hidden="true"></span>`;
      (idle.querySelector(".lt-cwd") as HTMLElement).textContent = tuiPath;
      el.activityList.append(empty, idle);
      return;
    }
    el.activityList.innerHTML = `<div class="empty-state">${
      activities.length === 0 ? "No tool calls yet." : "No matching tool calls."
    }</div>`;
    return;
  }

  if (state.uiStyle === "linux-tui") {
    const panel = el.panelActivity;
    const wasPinnedToBottom =
      !tuiHasRendered ||
      panel.scrollHeight - panel.scrollTop - panel.clientHeight <= 48;
    const tuiCwd = formatTuiPath(state.rootDir);

    const existingBlocks = new Map<string, HTMLElement>();
    for (const child of Array.from(el.activityList.children)) {
      if (child instanceof HTMLElement && child.classList.contains("lt-cmd-block") && child.dataset.actId) {
        if (existingBlocks.has(child.dataset.actId)) {
          child.remove();
        } else {
          existingBlocks.set(child.dataset.actId, child);
        }
      } else {
        child.remove();
      }
    }

    // Chronological order (oldest -> newest at bottom, like a real Linux terminal)
    const chronological = [...visible].reverse();
    const desiredNodes: HTMLElement[] = [];

    for (const act of chronological) {
      const sig = `${act.outcome}|${act.durationMs ?? ""}|${(act.detail || "").length}|${tuiCwd}`;
      const existing = existingBlocks.get(act.id);
      if (existing && existing.dataset.sig === sig) {
        const argsPre = existing.querySelector(".lt-args");
        if (argsPre instanceof HTMLElement) {
          argsPre.hidden = !expandedTuiArgsIds.has(act.id);
        }
        desiredNodes.push(existing);
      } else {
        existing?.remove();
        desiredNodes.push(buildTuiCommandBlock(act, tuiCwd, sig));
      }
    }

    const desiredSet = new Set<ChildNode>(desiredNodes);
    for (const child of Array.from(el.activityList.children)) {
      if (!desiredSet.has(child)) {
        child.remove();
      }
    }

    let cursor: ChildNode | null = el.activityList.firstChild;
    for (const node of desiredNodes) {
      if (node !== cursor) {
        el.activityList.insertBefore(node, cursor);
      } else {
        cursor = cursor.nextSibling;
      }
    }

    if (state.pendingApprovals.length === 0) {
      const idle = document.createElement("div");
      idle.className = "lt-idle-prompt";
      idle.innerHTML = `<span class="lt-host">pi-mcp@linux</span><span class="lt-sep">:</span><span class="lt-cwd"></span><span class="lt-sep">$</span><span class="lt-cursor" aria-hidden="true"></span>`;
      (idle.querySelector(".lt-cwd") as HTMLElement).textContent = tuiCwd;
      el.activityList.appendChild(idle);
    }

    tuiHasRendered = true;
    if (wasPinnedToBottom) {
      requestAnimationFrame(() => {
        el.panelActivity.scrollTop = el.panelActivity.scrollHeight;
      });
    }
    return;
  }

  tuiHasRendered = false;
  el.activityList.innerHTML = "";
  for (const act of visible) {
    const details = document.createElement("details");
    details.className = "activity-row";

    const summary = document.createElement("summary");

    const timeEl = document.createElement("span");
    timeEl.className = "act-time";
    timeEl.textContent = act.timestamp;

    const toolEl = document.createElement("span");
    toolEl.className = "act-tool";
    toolEl.textContent = act.toolName;

    const sumEl = document.createElement("span");
    sumEl.className = "act-summary";
    sumEl.textContent = act.summary;

    const outcome = document.createElement("span");
    outcome.className = `outcome-badge outcome-${act.outcome}`;
    outcome.textContent = act.outcome;

    if (isController && (activityDeviceFilter === "all" || (act.deviceId && act.deviceId !== "local"))) {
      const devEl = document.createElement("span");
      devEl.className = `act-device${act.deviceId && act.deviceId !== "local" ? " is-remote" : ""}`;
      devEl.textContent = act.deviceName || (act.deviceId === "local" || !act.deviceId ? "This PC" : act.deviceId);
      summary.append(timeEl, devEl);
      if (!selectedAgentId && (act.agentName || act.agentId)) {
        const agBadge = document.createElement("span");
        agBadge.className = "agent-badge";
        agBadge.textContent = act.agentName || act.agentId || "";
        agBadge.title = act.agentId || "";
        summary.append(agBadge);
      }
      summary.append(toolEl, sumEl, outcome);
    } else if (!selectedAgentId && (act.agentName || act.agentId)) {
      const agBadge = document.createElement("span");
      agBadge.className = "agent-badge";
      agBadge.textContent = act.agentName || act.agentId || "";
      agBadge.title = act.agentId || "";
      summary.append(timeEl, agBadge, toolEl, sumEl, outcome);
    } else {
      summary.append(timeEl, toolEl, sumEl, outcome);
    }

    const detailBody = document.createElement("div");
    detailBody.className = "activity-detail";

    const devLine = act.deviceName ? `Device: ${act.deviceName}\n` : "";
    const dur = typeof act.durationMs === "number" ? `Duration: ${act.durationMs}ms\n` : "";
    const det = act.detail ? `\nResult:\n${act.detail}` : "";
    const fullText = `${act.timestamp} ${act.toolName} (${act.outcome})\n${devLine}${dur}Arguments:\n${act.argsJson}${det}`;

    const detailHead = document.createElement("div");
    detailHead.className = "activity-detail-head";
    const copyRowBtn = document.createElement("button");
    copyRowBtn.type = "button";
    copyRowBtn.className = "compact-pill-btn";
    copyRowBtn.textContent = "Copy";
    copyRowBtn.addEventListener("click", async () => {
      await window.piMcp.copyText(fullText);
      flashButtonLabel(copyRowBtn, "Copied");
    });
    detailHead.appendChild(copyRowBtn);

    const pre = document.createElement("div");
    pre.textContent = `${devLine}${dur}Arguments:\n${act.argsJson}${det}`;

    detailBody.append(detailHead, pre);
    details.append(summary, detailBody);
    el.activityList.appendChild(details);
  }
}

function renderSkills(skills: SkillSummary[], mutedSkills: string[]): void {
  const mutedSet = new Set(mutedSkills.map((m) => m.toLowerCase()));
  const activeCount = skills.filter((s) => !mutedSet.has(s.name.toLowerCase())).length;
  el.skillsCount.textContent = String(activeCount);

  const q = skillFilter.trim().toLowerCase().replace(/^(?:skill:\s*)?\/+/, "");
  const filtered = q
    ? skills.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q) ||
          s.source.toLowerCase().includes(q),
      )
    : skills;

  if (filtered.length === 0) {
    el.skillsList.innerHTML = `<div class="empty-state">${
      skills.length === 0 ? "No skills found." : "No matching skills."
    }</div>`;
    return;
  }

  el.skillsList.innerHTML = "";
  for (const s of filtered) {
    const isMuted = mutedSet.has(s.name.toLowerCase());
    const row = document.createElement("div");
    row.className = `skill-row${isMuted ? " is-muted" : ""}`;

    const mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "skill-main";

    const top = document.createElement("div");
    top.className = "skill-row-top";

    const cmd = document.createElement("span");
    cmd.className = "skill-cmd";
    cmd.textContent = `/${s.name}`;

    const src = document.createElement("span");
    src.className = "skill-source";
    src.textContent = isMuted ? `${s.source} | muted` : s.source;

    top.append(cmd, src);

    const desc = document.createElement("div");
    desc.className = "skill-desc";
    desc.textContent = s.description || s.skillPath;

    mainBtn.append(top, desc);
    mainBtn.addEventListener("click", async () => {
      const doc = await window.piMcp.readSkillDocument(s.name);
      if (!doc) return;
      currentModalSkillCmd = `skill:/${doc.name}`;
      currentModalFilePath = doc.skillPath;
      el.skillDialogTitle.textContent = `/${doc.name}`;
      el.skillDialogMeta.textContent = `${doc.source} | ${doc.skillPath}`;
      el.skillDialogBody.textContent = doc.content;
      el.skillCopyCmdBtn.hidden = false;
      el.skillCopyCmdBtn.textContent = `Copy skill:/${doc.name}`;
      el.skillOpenFileBtn.hidden = false;
      el.skillDialog.showModal();
    });

    const actions = document.createElement("div");
    actions.className = "skill-actions";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "compact-pill-btn";
    copyBtn.textContent = "Copy";
    copyBtn.title = `Copy skill:/${s.name}`;
    copyBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      await window.piMcp.copyText(`skill:/${s.name}`);
      flashButtonLabel(copyBtn, "Copied");
    });

    const muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.className = `compact-pill-btn${isMuted ? " is-active" : ""}`;
    muteBtn.textContent = isMuted ? "Unmute" : "Mute";
    muteBtn.title = isMuted ? "Include in establish()" : "Mute from establish()";
    muteBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      render(await window.piMcp.toggleMuteSkill(s.name));
    });

    actions.append(copyBtn, muteBtn);
    row.append(mainBtn, actions);
    el.skillsList.appendChild(row);
  }
}

function updateHookMeta(text: string): void {
  const chars = text.length;
  const approxTokens = Math.ceil(chars / 4);
  el.hookMeta.textContent = `${chars.toLocaleString()} chars (~${approxTokens.toLocaleString()} tok)`;
}

function renderInstructions(state: MediatorState): void {
  if (document.activeElement !== el.customHookInput) {
    el.customHookInput.value = state.instructions.customHook;
  }
  updateHookMeta(el.customHookInput.value);

  el.directivesList.innerHTML = "";
  const items: InstructionSourceSummary[] = state.detectedDirectives;
  if (items.length === 0) {
    el.directivesList.innerHTML = `<div class="empty-state">No directive files detected for this workspace.</div>`;
    return;
  }

  for (const item of items) {
    const row = document.createElement("div");
    row.className = "directive-row";

    const info = document.createElement("div");
    info.className = "directive-info";

    if (item.id !== "custom") {
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = item.enabled;
      cb.setAttribute("aria-label", `Include ${item.label}`);
      cb.addEventListener("change", async () => {
        const patch =
          item.id === "global"
            ? { includeGlobalGeminiMd: cb.checked }
            : item.id === "workspace"
              ? { includeWorkspaceAgentsMd: cb.checked }
              : { includeJournalSummary: cb.checked };
        render(await window.piMcp.setDirectiveToggles(patch));
      });
      info.appendChild(cb);
    }

    const textCol = document.createElement("div");
    textCol.className = "directive-text";

    const lbl = document.createElement("span");
    lbl.className = "directive-label";
    lbl.textContent = `${item.label} (${formatBytes(item.bytes)})`;

    const pth = document.createElement("span");
    pth.className = "directive-path";
    pth.textContent = item.path;
    pth.title = item.path;

    textCol.append(lbl, pth);
    info.appendChild(textCol);

    const actions = document.createElement("div");
    actions.className = "skill-actions";

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "compact-pill-btn";
    openBtn.textContent = "Open";
    openBtn.addEventListener("click", async () => {
      await window.piMcp.openFile(item.path);
    });
    actions.appendChild(openBtn);

    if (item.id === "custom") {
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "mini-icon-btn danger";
      rmBtn.title = "Detach file";
      rmBtn.setAttribute("aria-label", `Detach ${item.label}`);
      rmBtn.textContent = "\u00d7";
      rmBtn.addEventListener("click", async () => {
        render(await window.piMcp.removeInstructionFile(item.path));
      });
      actions.appendChild(rmBtn);
    }

    row.append(info, actions);
    el.directivesList.appendChild(row);
  }
}

function formatProviderLabel(p: string): string {
  if (p === "ngrok") return "ngrok";
  if (p === "cloudflare") return "Cloudflare";
  if (p === "ssh") return "SSH";
  if (p === "tailscale") return "Tailscale";
  if (p === "local") return "Local";
  if (p === "auto") return "Auto";
  return "";
}

function renderSettingsValues(state: MediatorState): void {
  el.connUrl.textContent = state.connection.mcpUrl;
  el.connUrl.dataset.rawValue = state.connection.mcpUrl;
  const provLabel = formatProviderLabel(state.activeTunnelProvider);
  el.connProviderLabel.textContent = provLabel ? `(${provLabel})` : "";

  el.connClientId.textContent = maskSecret(state.connection.clientId);
  el.connClientId.dataset.rawValue = state.connection.clientId;

  el.connClientSecret.textContent = maskSecret(state.connection.clientSecret);
  el.connClientSecret.dataset.rawValue = state.connection.clientSecret;

  el.connAdminPw.textContent = maskSecret(state.connection.adminPassword);
  el.connAdminPw.dataset.rawValue = state.connection.adminPassword;

  el.connBearer.textContent = maskSecret(state.connection.bearerToken);
  el.connBearer.dataset.rawValue = state.connection.bearerToken;

  el.toggleSecretsBtn.textContent = revealSecrets ? "Hide credentials" : "Reveal credentials";
  el.optGlobalSkills.checked = state.includeGlobalAgentsSkills;
  el.optAutoFunnel.checked = state.autoStartFunnel;
  el.optTmpfilesTransfer.checked = state.tmpfilesTransferEnabled;
  el.optTmpfilesEncrypt.checked = state.tmpfilesEncryptEnabled;
  el.optTmpfilesEncrypt.disabled = !state.tmpfilesTransferEnabled;
  el.optTmpfilesEncryptRow.classList.toggle("is-disabled", !state.tmpfilesTransferEnabled);

  el.optCloudflareTransfer.checked = state.cloudflareTransfer.enabled;
  el.optCloudflareTransfer.disabled = state.tmpfilesTransferEnabled;
  el.optCloudflareTransferRow.classList.toggle("is-disabled", state.tmpfilesTransferEnabled);
  el.optRememberBoundary.checked = state.rememberWorkspaceBoundary;

  const cf = state.cloudflareTransfer;
  if (state.tmpfilesTransferEnabled) {
    el.cfTransferStatus.hidden = false;
    el.cfTransferStatus.textContent = state.tmpfilesEncryptEnabled
      ? "Overridden by tmpfiles.org Transfer (AES-256-GCM enabled)."
      : "Overridden by tmpfiles.org Transfer.";
    el.cfTransferStatus.className = "dialog-sub cf-transfer-status";
  } else if (!cf.enabled || cf.status === "off") {
    el.cfTransferStatus.hidden = true;
    el.cfTransferStatus.textContent = "";
    el.cfTransferStatus.className = "dialog-sub cf-transfer-status";
  } else if (cf.status === "live") {
    el.cfTransferStatus.hidden = false;
    el.cfTransferStatus.textContent = `Live: ${cf.url} (note: trycloudflare.com may return 403 to Google-Agent)`;
    el.cfTransferStatus.className = "dialog-sub cf-transfer-status is-live";
  } else if (cf.status === "starting") {
    el.cfTransferStatus.hidden = false;
    el.cfTransferStatus.textContent = `Starting cloudflared tunnel (attempt #${cf.attempt})...`;
    el.cfTransferStatus.className = "dialog-sub cf-transfer-status";
  } else {
    el.cfTransferStatus.hidden = false;
    el.cfTransferStatus.textContent = `Retrying in ${cf.retryInSec}s (attempt #${cf.attempt}): ${cf.error}`;
    el.cfTransferStatus.className = "dialog-sub cf-transfer-status is-warn";
  }

  document.querySelectorAll<HTMLButtonElement>(".provider-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.provider === state.tunnelProvider);
  });

  const showNgrokBox =
    state.tunnelProvider === "ngrok" ||
    Boolean(state.ngrokAuthToken) ||
    Boolean(state.ngrokDomain);
  el.ngrokSettingsBox.hidden = !showNgrokBox;
  el.ngrokLocalBadge.hidden = !state.ngrokHasLocalConfig;
  if (document.activeElement !== el.ngrokTokenInput) {
    el.ngrokTokenInput.value = state.ngrokAuthToken;
  }
  if (document.activeElement !== el.ngrokDomainInput) {
    el.ngrokDomainInput.value = state.ngrokDomain;
  }

  document.querySelectorAll<HTMLButtonElement>(".theme-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.theme === state.theme);
  });

  document.querySelectorAll<HTMLButtonElement>(".style-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.uiStyle === (state.uiStyle || "material"));
  });

  document.querySelectorAll<HTMLButtonElement>(".role-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.role === state.role);
  });
  el.optTailnetRow.hidden = state.role !== "node";
  el.optTailnetAccess.checked = state.tailnetAccessEnabled;

  const u = state.updateState;
  const modeTag = u.installMode === "dev-local" ? " (local dev)" : "";
  el.updateVersionLabel.textContent = `v${state.appVersion}${modeTag}`;
  document.querySelectorAll<HTMLButtonElement>(".update-channel-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.channel === state.updateChannel);
  });
  el.updateCheckBtn.disabled = u.status === "checking" || u.status === "downloading";
  const showApply = u.status === "available" || u.status === "downloaded";
  el.updateApplyBtn.hidden = !showApply;
  el.updateApplyBtn.disabled = u.status === "downloading";
  if (u.status === "checking") {
    el.updateStatusText.textContent = "Checking GitHub releases...";
  } else if (u.status === "downloading") {
    const pctText = u.progress > 0 ? ` (${u.progress}%)` : "";
    el.updateStatusText.textContent = `Downloading ${u.assetName || "update"}${pctText}...`;
  } else if (u.status === "downloaded") {
    el.updateStatusText.textContent = u.message || `Downloaded ${u.assetName}.`;
    el.updateApplyBtn.textContent = "Open folder";
  } else if (u.status === "available") {
    const chLabel = u.channel === "stable" ? "Stable" : "Experimental";
    el.updateStatusText.textContent = u.message || `Update available: v${u.latestVersion}`;
    el.updateApplyBtn.textContent = u.isChannelSwitch
      ? `Switch to ${chLabel} v${u.latestVersion}`
      : `Update to v${u.latestVersion}`;
  } else if (u.status === "up-to-date") {
    el.updateStatusText.textContent = u.message || "You are on the latest version.";
  } else if (u.status === "error") {
    el.updateStatusText.textContent = u.error || "Could not check updates.";
  } else {
    el.updateStatusText.textContent = `Channel: ${state.updateChannel}`;
  }
}

function renderDevices(state: MediatorState): void {
  const isController = state.role === "controller";
  el.tabDevices.hidden = !isController;
  el.tabShare.hidden = isController;
  if (!isController && activeTab === "devices") {
    switchTab("activity");
  }
  if (isController && activeTab === "share") {
    switchTab("devices");
  }

  const onlineDetected = state.devices.filter((d) => d.online && d.piMcpDetected).length;
  el.devicesCount.textContent = String(onlineDetected);

  const activePeer = state.devices.find((d) => d.id === state.activeDeviceId);
  if (isController && state.activeDeviceId !== "local" && activePeer) {
    el.activeDeviceBanner.hidden = false;
    el.activeDeviceText.textContent = `Routing to ${activePeer.name} (${activePeer.os}, ${activePeer.transport})`;
  } else {
    el.activeDeviceBanner.hidden = true;
  }
  if (isController) {
    const opts: Array<{ id: string; label: string; disabled: boolean }> = [
      { id: "local", label: "This PC", disabled: false },
      ...state.devices.map((d) => ({
        id: d.id,
        label: `${d.name}${d.online ? "" : " (offline)"}`,
        disabled: !d.online || !d.piMcpDetected,
      })),
    ];
    el.activeDeviceSelect.innerHTML = "";
    for (const o of opts) {
      const opt = document.createElement("option");
      opt.value = o.id;
      opt.textContent = o.label;
      opt.disabled = o.disabled && o.id !== state.activeDeviceId;
      el.activeDeviceSelect.appendChild(opt);
    }
    el.activeDeviceSelect.value = state.activeDeviceId;
  }

  el.devicesList.innerHTML = "";
  const makeDeviceRow = (peer: DevicePeer, isLocal: boolean) => {
    const row = document.createElement("div");
    const isActive = state.activeDeviceId === peer.id;
    row.className = `device-row${isActive ? " is-active" : ""}`;

    const info = document.createElement("div");
    info.className = "device-info";
    const top = document.createElement("div");
    top.className = "skill-row-top";
    const dot = document.createElement("span");
    dot.className = `device-dot${peer.online ? " online" : ""}`;
    const name = document.createElement("span");
    name.className = "device-name";
    name.textContent = peer.name;
    const badge = document.createElement("span");
    badge.className = "skill-source";
    badge.textContent = `${peer.os} · ${peer.transport}`;
    top.append(dot, name, badge);
    if (!isLocal && peer.piMcpVersion && peer.piMcpVersion.replace(/^v/i, "") !== state.appVersion.replace(/^v/i, "")) {
      const mm = document.createElement("span");
      mm.className = "version-mismatch";
      mm.textContent = `v${peer.piMcpVersion} mismatch`;
      top.append(mm);
    }
    const sub = document.createElement("div");
    sub.className = "directive-path";
    sub.textContent = isLocal
      ? "Local workstation (outbound Controller)"
      : `${peer.url}${peer.piMcpVersion ? ` · v${peer.piMcpVersion}` : ""}${peer.trusted ? " · trusted" : ""}`;
    info.append(top, sub);

    const actions = document.createElement("div");
    actions.className = "skill-actions";
    const useBtn = document.createElement("button");
    useBtn.type = "button";
    useBtn.className = isActive ? "compact-pill-btn is-active" : "tonal-btn";
    useBtn.textContent = isActive ? "Active" : "Use";
    useBtn.disabled = !isLocal && (!peer.online || !peer.piMcpDetected);
    useBtn.addEventListener("click", async () => {
      render(await window.piMcp.selectDevice(peer.id));
    });
    actions.append(useBtn);

    if (!isLocal && (peer.ephemeral || peer.transport !== "tailscale")) {
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "compact-pill-btn";
      rmBtn.textContent = "Remove";
      rmBtn.addEventListener("click", async () => {
        render(await window.piMcp.removeDevice(peer.id));
      });
      actions.append(rmBtn);
    }

    row.append(info, actions);
    return row;
  };

  el.devicesList.append(
    makeDeviceRow(
      {
        id: "local",
        name: "This PC",
        url: state.connection.localUrl,
        os: state.platform,
        transport: "local",
        online: true,
        piMcpDetected: true,
        trusted: true,
      },
      true,
    ),
  );

  for (const peer of state.devices) {
    el.devicesList.append(makeDeviceRow(peer, false));
  }
}

function renderShare(state: MediatorState): void {
  const s = state.shareSession;
  el.optPersistLan.checked = state.persistLanShare;
  el.shareStopBtn.hidden = !s.active;
  el.shareErrorText.hidden = !s.error;
  el.shareErrorText.textContent = s.error || "";
  el.shareStatusTag.textContent = s.active
    ? s.transport === "lan" && !s.expiresAt
      ? "Persistent LAN"
      : `Live (${s.transport})`
    : "Idle";
  el.shareQrBox.hidden = !s.active;
  if (s.active) {
    el.shareQrSvg.innerHTML = s.qrSvg;
    el.shareUrlText.textContent = s.url;
    el.shareCopyPayloadBtn.dataset.payload = s.payload;
    if (!s.expiresAt && s.transport === "lan") {
      el.shareExpiryText.textContent = "Persistent LAN credentials active. Survives restarts on this device.";
    } else {
      const mins = Math.max(1, Math.round((s.expiresAt - Date.now()) / 60_000));
      el.shareExpiryText.textContent = `Token expires in ~${mins} min or when Pi-MCP closes.`;
    }
  } else {
    el.shareQrSvg.innerHTML = "";
    el.shareUrlText.textContent = "";
    el.shareExpiryText.textContent = "";
  }
}

function renderAgentTabs(agents: AgentSessionSummary[]): void {
  if (selectedAgentId && !agents.some((a) => a.id === selectedAgentId)) {
    selectedAgentId = null;
  }
  if (agents.length === 0) {
    el.agentTabsBar.hidden = true;
    el.agentTabsBar.innerHTML = "";
    return;
  }
  el.agentTabsBar.hidden = false;
  el.agentTabsBar.innerHTML = "";

  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = `agent-tab${selectedAgentId === null ? " active" : ""}`;
  allBtn.textContent = `All (${agents.length})`;
  allBtn.addEventListener("click", () => {
    selectedAgentId = null;
    if (currentState) render(currentState);
  });
  el.agentTabsBar.appendChild(allBtn);

  for (const agent of agents) {
    const tab = document.createElement("div");
    tab.className = `agent-tab${selectedAgentId === agent.id ? " active" : ""}`;
    tab.title = `${agent.id} · ${agent.cwd}`;
    tab.setAttribute("role", "button");
    tab.tabIndex = 0;

    if (agent.pendingApprovalCount > 0) {
      const dot = document.createElement("span");
      dot.className = "agent-tab-dot";
      dot.title = `${agent.pendingApprovalCount} approval(s) waiting`;
      tab.appendChild(dot);
    }

    const label = document.createElement("span");
    label.textContent = agent.name;
    tab.appendChild(label);

    if (agent.name !== agent.id) {
      const idSpan = document.createElement("span");
      idSpan.className = "agent-tab-id";
      idSpan.textContent = agent.id;
      tab.appendChild(idSpan);
    }

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "agent-tab-close";
    closeBtn.title = `Close ${agent.name}`;
    closeBtn.setAttribute("aria-label", `Close agent ${agent.name}`);
    closeBtn.textContent = "\u00d7";
    closeBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (selectedAgentId === agent.id) selectedAgentId = null;
      render(await window.piMcp.closeAgent(agent.id));
    });
    tab.appendChild(closeBtn);

    tab.addEventListener("click", () => {
      selectedAgentId = agent.id;
      if (currentState) render(currentState);
    });
    tab.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        selectedAgentId = agent.id;
        if (currentState) render(currentState);
      }
    });
    el.agentTabsBar.appendChild(tab);
  }
}

function render(state: MediatorState): void {
  currentState = state;
  document.documentElement.dataset.theme = state.resolvedDark ? "dark" : "light";
  document.documentElement.dataset.uiStyle = state.uiStyle || "material";

  const shellPresetBtn = document.querySelector<HTMLButtonElement>('.preset-chip[data-preset="ps51"]');
  if (shellPresetBtn) {
    shellPresetBtn.textContent = state.platform === "win32" ? "PowerShell 5.1" : "Bash / POSIX";
  }

  el.workspaceLabel.textContent =
    state.uiStyle === "linux-tui" ? `${formatTuiPath(state.rootDir)} \u25be` : folderBasename(state.rootDir);
  el.workspaceBtn.title = state.rootDir;
  renderWorkspaceMenu(state);

  el.boundaryLabel.textContent = state.unrestricted ? "Full PC" : "Jailed";
  el.boundaryBtn.classList.toggle("active-warn", state.unrestricted);

  const hasUpdate =
    state.updateState.status === "available" ||
    state.updateState.status === "downloading" ||
    state.updateState.status === "downloaded";
  el.updateBtn.hidden = !hasUpdate;
  if (state.updateState.status === "downloading") {
    el.updateBtn.textContent =
      state.updateState.progress > 0 ? `Updating ${state.updateState.progress}%` : "Updating...";
    el.updateBtn.disabled = true;
  } else if (state.updateState.status === "downloaded") {
    el.updateBtn.textContent = "Open update";
    el.updateBtn.disabled = false;
  } else if (state.updateState.status === "available") {
    el.updateBtn.textContent = state.updateState.isChannelSwitch
      ? `Switch v${state.updateState.latestVersion}`
      : `Update v${state.updateState.latestVersion}`;
    el.updateBtn.disabled = false;
  }

  const isTransitioning = state.tunnelState === "starting" || state.tunnelState === "stopping";
  el.funnelBtn.disabled = isTransitioning || state.tunnelProvider === "local";
  el.funnelSpinner.hidden = !isTransitioning;
  el.funnelBtn.classList.toggle("is-live", state.tunnelState === "live");
  if (state.tunnelState === "starting") {
    el.funnelBtnLabel.textContent = "Starting...";
    el.funnelBtn.title = state.tunnelStatusNote || "Starting public tunnel...";
  } else if (state.tunnelState === "stopping") {
    el.funnelBtnLabel.textContent = "Stopping...";
    el.funnelBtn.title = "Stopping tunnel...";
  } else if (state.tunnelState === "live") {
    el.funnelBtnLabel.textContent = "Stop Tunnel";
    el.funnelBtn.title = `Live via ${formatProviderLabel(state.activeTunnelProvider) || "tunnel"}`;
  } else if (state.tunnelProvider === "local") {
    el.funnelBtnLabel.textContent = "Local Only";
    el.funnelBtn.title = "Switch Tunnel provider in Settings to expose a public URL";
  } else {
    el.funnelBtnLabel.textContent = "Start Tunnel";
    el.funnelBtn.title = `Start public tunnel (${formatProviderLabel(state.tunnelProvider)})`;
  }

  if (state.tunnelState === "error" && state.tunnelError) {
    el.errorBanner.hidden = false;
    el.errorBannerText.textContent = state.tunnelError;
    const canOfferNgrok =
      state.tunnelProvider !== "ngrok" &&
      (Boolean(state.ngrokAuthToken) || state.ngrokHasLocalConfig);
    el.errorNgrokBtn.hidden = !canOfferNgrok;
    el.errorSshBtn.hidden = state.tunnelProvider === "ssh";
  } else {
    el.errorBanner.hidden = true;
    el.errorNgrokBtn.hidden = true;
    el.errorSshBtn.hidden = true;
  }

  if (state.tunnelState === "live" && state.publicUrl) {
    el.liveUrlBar.hidden = false;
    el.liveUrlProvider.textContent = formatProviderLabel(state.activeTunnelProvider) || "Live";
    el.liveUrlText.textContent = state.connection.mcpUrl;
    el.liveUrlText.title = state.connection.mcpUrl;
    el.liveUrlCopyBtn.hidden = false;
  } else if (state.tunnelState === "starting" && state.tunnelStatusNote) {
    el.liveUrlBar.hidden = false;
    el.liveUrlProvider.textContent = formatProviderLabel(state.tunnelProvider) || "Tunnel";
    el.liveUrlText.textContent = state.tunnelStatusNote;
    el.liveUrlText.title = state.tunnelStatusNote;
    el.liveUrlCopyBtn.hidden = true;
  } else {
    el.liveUrlBar.hidden = true;
  }

  document.querySelectorAll<HTMLButtonElement>(".seg-btn").forEach((btn) => {
    btn.setAttribute("aria-checked", String(btn.dataset.mode === state.securityMode));
  });
  el.securitySummary.textContent = SECURITY_DESCRIPTIONS[state.securityMode];

  renderAgentTabs(state.agents || []);
  const scopedApprovals = getScopedApprovals(state);
  const scopedTasks = selectedAgentId
    ? state.runningTasks.filter((t) => t.agentId === selectedAgentId)
    : state.runningTasks;
  const scopedActivities = selectedAgentId
    ? state.activities.filter((a) => a.agentId === selectedAgentId)
    : state.activities;
  const selectedAgent = selectedAgentId
    ? (state.agents || []).find((a) => a.id === selectedAgentId)
    : undefined;
  const scopedEstablished = selectedAgent ? selectedAgent.established : state.sessionEstablished;
  el.newSessionBtn.textContent = selectedAgent ? "Reset Tab" : "New Session";

  renderApprovals(scopedApprovals);
  renderRunningTasks(scopedTasks);
  renderAllowedGrants(state.sessionAllowedDirs);
  renderActivities(state);
  renderSkills(state.skills, state.mutedSkills);
  renderInstructions(state);
  renderDevices(state);
  renderShare(state);
  renderSettingsValues(state);
}

function switchTab(tab: "activity" | "skills" | "instructions" | "devices" | "share"): void {
  activeTab = tab;
  el.tabActivity.classList.toggle("active", tab === "activity");
  el.tabSkills.classList.toggle("active", tab === "skills");
  el.tabInstructions.classList.toggle("active", tab === "instructions");
  el.tabDevices.classList.toggle("active", tab === "devices");
  el.tabShare.classList.toggle("active", tab === "share");
  el.tabActivity.setAttribute("aria-selected", String(tab === "activity"));
  el.tabSkills.setAttribute("aria-selected", String(tab === "skills"));
  el.tabInstructions.setAttribute("aria-selected", String(tab === "instructions"));
  el.tabDevices.setAttribute("aria-selected", String(tab === "devices"));
  el.tabShare.setAttribute("aria-selected", String(tab === "share"));
  el.panelActivity.hidden = tab !== "activity";
  el.panelSkills.hidden = tab !== "skills";
  el.panelInstructions.hidden = tab !== "instructions";
  el.panelDevices.hidden = tab !== "devices";
  el.panelShare.hidden = tab !== "share";
  el.skillSearchInput.hidden = tab !== "skills";
  el.previewEstablishBtn.hidden = tab !== "instructions";
  el.pairCodeToggleBtn.hidden = tab !== "devices";
  el.copyPairUrlBtn.hidden = tab !== "devices";
  el.discoverDevicesBtn.hidden = tab !== "devices";
  if (tab === "activity" && activityDirty && currentState) {
    renderActivities(currentState);
  }
  if (tab === "devices") {
    void window.piMcp.discoverDevices().then((next) => render(next));
  }
  if (currentState) {
    el.newSessionBtn.hidden =
      tab !== "activity" || (!currentState.sessionEstablished && currentState.activities.length === 0);
    el.exportTranscriptBtn.hidden = tab !== "activity" || currentState.activities.length === 0;
    el.activityErrorsBtn.hidden = tab !== "activity" || currentState.activities.length === 0;
  }
}

el.workspaceBtn.addEventListener("click", () => {
  const nextHidden = !el.workspaceMenu.hidden;
  el.workspaceMenu.hidden = nextHidden;
  el.workspaceBtn.setAttribute("aria-expanded", String(!nextHidden));
});

document.addEventListener("click", (e) => {
  if (!el.workspaceMenu.hidden && !el.workspaceBtn.contains(e.target as Node) && !el.workspaceMenu.contains(e.target as Node)) {
    el.workspaceMenu.hidden = true;
    el.workspaceBtn.setAttribute("aria-expanded", "false");
  }
});

document.addEventListener("keydown", async (e) => {
  if (e.key === "Escape" && !el.workspaceMenu.hidden) {
    el.workspaceMenu.hidden = true;
    el.workspaceBtn.setAttribute("aria-expanded", "false");
    el.workspaceBtn.focus();
    return;
  }
  const activeTag = document.activeElement?.tagName || "";
  const inTextField = activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT";
  if (currentState?.uiStyle === "linux-tui" && !inTextField && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === "1") { e.preventDefault(); switchTab("activity"); return; }
    if (e.key === "2") { e.preventDefault(); switchTab("skills"); return; }
    if (e.key === "3") { e.preventDefault(); switchTab("instructions"); return; }
    if (e.key === "4" && !el.tabDevices.hidden) { e.preventDefault(); switchTab("devices"); return; }
    if (e.key === "5" && !el.tabShare.hidden) { e.preventDefault(); switchTab("share"); return; }
    if (e.key === "/") {
      e.preventDefault();
      switchTab("skills");
      el.skillSearchInput.focus();
      el.skillSearchInput.select();
      return;
    }
    if (e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (el.settingsDialog.open) el.settingsDialog.close();
      else el.settingsDialog.showModal();
      return;
    }
    if (!el.settingsDialog.open && !el.skillDialog.open) {
      const scopedApprovals = getScopedApprovals(currentState);
      if (scopedApprovals.length > 0) {
        if (e.key.toLowerCase() === "y") {
          e.preventDefault();
          render(await window.piMcp.resolveApproval(scopedApprovals[0].id, true));
          return;
        }
        if (e.key.toLowerCase() === "n") {
          e.preventDefault();
          render(await window.piMcp.resolveApproval(scopedApprovals[0].id, false));
          return;
        }
      }
    }
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    switchTab("skills");
    el.skillSearchInput.focus();
    el.skillSearchInput.select();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
    if (e.key === "1") {
      e.preventDefault();
      switchTab("activity");
      return;
    }
    if (e.key === "2") {
      e.preventDefault();
      switchTab("skills");
      return;
    }
    if (e.key === "3") {
      e.preventDefault();
      switchTab("instructions");
      return;
    }
    if (
      e.key === "Enter" &&
      !el.settingsDialog.open &&
      !el.skillDialog.open &&
      currentState
    ) {
      const scopedApprovals = getScopedApprovals(currentState);
      if (scopedApprovals.length === 0) return;
      e.preventDefault();
      render(await window.piMcp.resolveApproval(scopedApprovals[0].id, true));
    }
  }
});

el.boundaryBtn.addEventListener("click", async () => {
  if (!currentState) return;
  render(await window.piMcp.setUnrestricted(!currentState.unrestricted));
});

el.funnelBtn.addEventListener("click", async () => {
  if (!currentState) return;
  if (currentState.tunnelState === "live") {
    render(await window.piMcp.stopFunnel());
  } else {
    render(await window.piMcp.startFunnel());
  }
});

el.errorNgrokBtn.addEventListener("click", async () => {
  await window.piMcp.setTunnelProvider("ngrok");
  render(await window.piMcp.startFunnel());
});

el.errorSshBtn.addEventListener("click", async () => {
  await window.piMcp.setTunnelProvider("ssh");
  render(await window.piMcp.startFunnel());
});

el.errorRetryBtn.addEventListener("click", async () => {
  render(await window.piMcp.startFunnel());
});

el.liveUrlCopyBtn.addEventListener("click", async () => {
  if (!currentState?.connection.mcpUrl) return;
  await window.piMcp.copyText(currentState.connection.mcpUrl);
  flashButtonLabel(el.liveUrlCopyBtn, "Copied");
});

document.querySelectorAll<HTMLButtonElement>(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const mode = btn.dataset.mode as SecurityMode;
    render(await window.piMcp.setSecurityMode(mode));
  });
});

el.tabActivity.addEventListener("click", () => switchTab("activity"));
el.tabSkills.addEventListener("click", () => switchTab("skills"));
el.tabInstructions.addEventListener("click", () => switchTab("instructions"));
el.tabDevices.addEventListener("click", () => switchTab("devices"));
el.tabShare.addEventListener("click", () => switchTab("share"));

el.discoverDevicesBtn.addEventListener("click", async () => {
  render(await window.piMcp.discoverDevices());
});

el.pairCodeToggleBtn.addEventListener("click", () => {
  el.pairInlineBar.hidden = !el.pairInlineBar.hidden;
  if (!el.pairInlineBar.hidden) {
    el.pairCodeStatus.hidden = true;
    el.pairCodeInput.focus();
  }
});

async function submitInlinePairCode(): Promise<void> {
  const code = el.pairCodeInput.value.trim();
  if (!code) {
    el.pairCodeStatus.hidden = false;
    el.pairCodeStatus.className = "pair-inline-status is-err";
    el.pairCodeStatus.textContent = "Paste a pairing code first.";
    return;
  }
  el.pairCodeSubmitBtn.disabled = true;
  el.pairCodeStatus.hidden = false;
  el.pairCodeStatus.className = "pair-inline-status";
  el.pairCodeStatus.textContent = "Pairing...";
  try {
    const res = await window.piMcp.claimPairingCode(code);
    render(res.state);
    el.pairCodeStatus.className = `pair-inline-status ${res.ok ? "is-ok" : "is-err"}`;
    el.pairCodeStatus.textContent = res.message;
    if (res.ok) {
      el.pairCodeInput.value = "";
    }
  } finally {
    el.pairCodeSubmitBtn.disabled = false;
  }
}

el.pairCodeSubmitBtn.addEventListener("click", () => void submitInlinePairCode());
el.pairCodeInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void submitInlinePairCode();
  }
});

el.copyPairUrlBtn.addEventListener("click", async () => {
  if (!currentState) return;
  const base =
    currentState.publicUrl ||
    currentState.connection?.localUrl ||
    "http://127.0.0.1:3847";
  await window.piMcp.copyText(`${base.replace(/\/+$/, "")}/pair`);
  flashButtonLabel(el.copyPairUrlBtn, "Copied");
});

el.activeDeviceResetBtn.addEventListener("click", async () => {
  render(await window.piMcp.selectDevice("local"));
});

el.shareLanBtn.addEventListener("click", async () => {
  el.shareStatusTag.textContent = "Starting LAN...";
  render(await window.piMcp.startShareSession("lan"));
});

el.shareCfBtn.addEventListener("click", async () => {
  el.shareStatusTag.textContent = "Starting Cloudflared...";
  render(await window.piMcp.startShareSession("cloudflare"));
});

el.shareStopBtn.addEventListener("click", async () => {
  render(await window.piMcp.stopShareSession());
});

el.shareCopyPayloadBtn.addEventListener("click", async () => {
  const payload = el.shareCopyPayloadBtn.dataset.payload || "";
  if (!payload) return;
  await window.piMcp.copyText(payload);
  flashButtonLabel(el.shareCopyPayloadBtn, "Copied");
});

el.optTailnetAccess.addEventListener("change", async () => {
  render(await window.piMcp.setTailnetAccess(el.optTailnetAccess.checked));
});

document.querySelectorAll<HTMLButtonElement>(".role-pill").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const role = btn.dataset.role as DeviceRole;
    render(await window.piMcp.setRole(role));
  });
});

el.activityErrorsBtn.addEventListener("click", () => {
  activityErrorsOnly = !activityErrorsOnly;
  if (currentState) renderActivities(currentState);
});

el.exportTranscriptBtn.addEventListener("click", async () => {
  const res = await window.piMcp.exportTranscript();
  if (res.ok) {
    flashButtonLabel(el.exportTranscriptBtn, `Saved (${res.count})`);
  }
});

el.newSessionBtn.addEventListener("click", async () => {
  render(await window.piMcp.newSession(selectedAgentId || undefined));
});

el.skillSearchInput.addEventListener("input", () => {
  skillFilter = el.skillSearchInput.value;
  if (currentState) renderSkills(currentState.skills, currentState.mutedSkills);
});

el.customHookInput.addEventListener("input", () => {
  const val = el.customHookInput.value;
  updateHookMeta(val);
  if (hookSaveTimer !== null) window.clearTimeout(hookSaveTimer);
  hookSaveTimer = window.setTimeout(async () => {
    hookSaveTimer = null;
    await window.piMcp.setCustomHook(el.customHookInput.value);
  }, 350);
});

document.querySelectorAll<HTMLButtonElement>(".preset-chip").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const rawKey = btn.dataset.preset || "";
    const key = rawKey === "ps51" && currentState?.platform && currentState.platform !== "win32" ? "bash" : rawKey;
    const presetText = HOOK_PRESETS[key] ?? "";
    if (key === "clear") {
      el.customHookInput.value = "";
    } else {
      const existing = el.customHookInput.value.trim();
      el.customHookInput.value = existing ? `${existing}\n${presetText}` : presetText;
    }
    updateHookMeta(el.customHookInput.value);
    render(await window.piMcp.setCustomHook(el.customHookInput.value));
  });
});

el.attachMdBtn.addEventListener("click", async () => {
  render(await window.piMcp.pickInstructionFile());
});

el.previewEstablishBtn.addEventListener("click", async () => {
  const payload = await window.piMcp.previewEstablishPayload();
  const approxTok = Math.ceil(payload.length / 4);
  currentModalSkillCmd = "";
  currentModalFilePath = "";
  el.skillDialogTitle.textContent = "establish() Payload Preview";
  el.skillDialogMeta.textContent = `${payload.length.toLocaleString()} chars (~${approxTok.toLocaleString()} tokens)`;
  el.skillDialogBody.textContent = payload;
  el.skillCopyCmdBtn.hidden = true;
  el.skillOpenFileBtn.hidden = true;
  el.skillDialog.showModal();
});

el.skillCopyCmdBtn.addEventListener("click", async () => {
  if (!currentModalSkillCmd) return;
  await window.piMcp.copyText(currentModalSkillCmd);
  flashButtonLabel(el.skillCopyCmdBtn, "Copied");
});

el.skillCopyBodyBtn.addEventListener("click", async () => {
  await window.piMcp.copyText(el.skillDialogBody.textContent || "");
  flashButtonLabel(el.skillCopyBodyBtn, "Copied");
});

el.skillOpenFileBtn.addEventListener("click", async () => {
  if (currentModalFilePath) {
    await window.piMcp.openFile(currentModalFilePath);
  }
});

el.settingsBtn.addEventListener("click", () => {
  el.settingsDialog.showModal();
});

el.settingsCloseBtn.addEventListener("click", () => el.settingsDialog.close());
el.settingsDoneBtn.addEventListener("click", () => el.settingsDialog.close());
el.skillCloseBtn.addEventListener("click", () => el.skillDialog.close());

el.toggleSecretsBtn.addEventListener("click", () => {
  revealSecrets = !revealSecrets;
  if (currentState) renderSettingsValues(currentState);
});

el.openLogsBtn.addEventListener("click", async () => {
  await window.piMcp.openLogsFolder();
});

el.rearmEstablishBtn.addEventListener("click", async () => {
  const prev = el.rearmEstablishBtn.textContent;
  render(await window.piMcp.newSession());
  el.rearmEstablishBtn.textContent = "Reset";
  setTimeout(() => {
    el.rearmEstablishBtn.textContent = prev;
  }, 1500);
});

el.optGlobalSkills.addEventListener("change", async () => {
  render(await window.piMcp.setIncludeGlobalAgentsSkills(el.optGlobalSkills.checked));
});

el.optAutoFunnel.addEventListener("change", async () => {
  render(await window.piMcp.setAutoStartFunnel(el.optAutoFunnel.checked));
});

el.optCloudflareTransfer.addEventListener("change", async () => {
  render(await window.piMcp.setCloudflareTransfer(el.optCloudflareTransfer.checked));
});

el.optTmpfilesTransfer.addEventListener("change", async () => {
  render(await window.piMcp.setTmpfilesTransfer(el.optTmpfilesTransfer.checked));
});

el.optTmpfilesEncrypt.addEventListener("change", async () => {
  render(await window.piMcp.setTmpfilesEncrypt(el.optTmpfilesEncrypt.checked));
});

el.optRememberBoundary.addEventListener("change", async () => {
  render(await window.piMcp.setRememberWorkspaceBoundary(el.optRememberBoundary.checked));
});

el.ngrokSaveBtn.addEventListener("click", async () => {
  const token = el.ngrokTokenInput.value.trim();
  const domain = el.ngrokDomainInput.value.trim();
  const next = await window.piMcp.setNgrokConfig(token, domain);
  render(next);
  flashButtonLabel(el.ngrokSaveBtn, "Saved");
  if (next.tunnelProvider === "ngrok" && next.tunnelState !== "live") {
    render(await window.piMcp.startFunnel());
  }
});

document.querySelectorAll<HTMLButtonElement>(".provider-pill").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const provider = btn.dataset.provider as TunnelProvider;
    render(await window.piMcp.setTunnelProvider(provider));
  });
});

document.querySelectorAll<HTMLButtonElement>(".theme-pill").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const theme = btn.dataset.theme as ThemeMode;
    render(await window.piMcp.setTheme(theme));
  });
});

document.querySelectorAll<HTMLButtonElement>(".style-pill").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const style = btn.dataset.uiStyle as UiStyle;
    render(await window.piMcp.setUiStyle(style));
  });
});

document.querySelectorAll<HTMLButtonElement>(".copy-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const targetId = btn.dataset.copyTarget;
    if (!targetId) return;
    const codeEl = document.getElementById(targetId);
    const val = codeEl?.dataset.rawValue || codeEl?.textContent || "";
    await window.piMcp.copyText(val);
    const prev = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => {
      btn.textContent = prev;
    }, 1200);
  });
});

el.quitAppBtn.addEventListener("click", async () => {
  await window.piMcp.quitApp();
});

el.activityDeviceFilter.addEventListener("change", () => {
  activityDeviceFilter = el.activityDeviceFilter.value || "all";
  if (currentState) renderActivities(currentState);
});

el.activeDeviceSelect.addEventListener("change", async () => {
  render(await window.piMcp.selectDevice(el.activeDeviceSelect.value || "local"));
});

el.optPersistLan.addEventListener("change", async () => {
  render(await window.piMcp.setPersistLanShare(el.optPersistLan.checked));
});

el.updateBtn.addEventListener("click", async () => {
  render(await window.piMcp.applyUpdate());
});

el.updateApplyBtn.addEventListener("click", async () => {
  render(await window.piMcp.applyUpdate());
});

el.updateCheckBtn.addEventListener("click", async () => {
  render(await window.piMcp.checkForUpdates());
});

document.querySelectorAll<HTMLButtonElement>(".update-channel-pill").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const ch = (btn.dataset.channel === "stable" ? "stable" : "experimental") as UpdateChannel;
    render(await window.piMcp.setUpdateChannel(ch));
  });
});

setInterval(() => {
  if (!currentState) return;
  if (currentState.pendingApprovals.length > 0) {
    updateApprovalTimers(currentState.pendingApprovals);
  }
  if (currentState.runningTasks.length > 0) {
    updateRunningTaskTimers(currentState.runningTasks);
  }
}, 1000);

window.piMcp.onStateChange((state) => render(state));
void window.piMcp.getState().then((state) => render(state));
