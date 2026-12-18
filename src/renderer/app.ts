import type {
  ActivityEntry,
  ApprovalRequest,
  MediatorState,
  PiMcpApi,
  SecurityMode,
  SkillSummary,
  ThemeMode,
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

let currentState: MediatorState | null = null;
let activeTab: "activity" | "skills" = "activity";
let revealSecrets = false;
let skillFilter = "";

const el = {
  workspaceBtn: document.getElementById("workspace-btn") as HTMLButtonElement,
  workspaceLabel: document.getElementById("workspace-label") as HTMLSpanElement,
  workspaceMenu: document.getElementById("workspace-menu") as HTMLDivElement,
  boundaryBtn: document.getElementById("boundary-btn") as HTMLButtonElement,
  boundaryLabel: document.getElementById("boundary-label") as HTMLSpanElement,
  funnelBtn: document.getElementById("funnel-btn") as HTMLButtonElement,
  funnelBtnLabel: document.getElementById("funnel-btn-label") as HTMLSpanElement,
  funnelSpinner: document.getElementById("funnel-spinner") as HTMLSpanElement,
  settingsBtn: document.getElementById("settings-btn") as HTMLButtonElement,
  errorBanner: document.getElementById("error-banner") as HTMLDivElement,
  errorBannerText: document.getElementById("error-banner-text") as HTMLSpanElement,
  errorRetryBtn: document.getElementById("error-retry-btn") as HTMLButtonElement,
  securitySummary: document.getElementById("security-summary") as HTMLParagraphElement,
  approvalSection: document.getElementById("approval-section") as HTMLElement,
  tabActivity: document.getElementById("tab-activity") as HTMLButtonElement,
  tabSkills: document.getElementById("tab-skills") as HTMLButtonElement,
  panelActivity: document.getElementById("panel-activity") as HTMLElement,
  panelSkills: document.getElementById("panel-skills") as HTMLElement,
  skillsCount: document.getElementById("skills-count") as HTMLSpanElement,
  newSessionBtn: document.getElementById("new-session-btn") as HTMLButtonElement,
  skillSearchInput: document.getElementById("skill-search-input") as HTMLInputElement,
  activityList: document.getElementById("activity-list") as HTMLDivElement,
  skillsList: document.getElementById("skills-list") as HTMLDivElement,
  settingsDialog: document.getElementById("settings-dialog") as HTMLDialogElement,
  settingsCloseBtn: document.getElementById("settings-close-btn") as HTMLButtonElement,
  settingsDoneBtn: document.getElementById("settings-done-btn") as HTMLButtonElement,
  toggleSecretsBtn: document.getElementById("toggle-secrets-btn") as HTMLButtonElement,
  openLogsBtn: document.getElementById("open-logs-btn") as HTMLButtonElement,
  rearmEstablishBtn: document.getElementById("rearm-establish-btn") as HTMLButtonElement,
  optGlobalSkills: document.getElementById("opt-global-skills") as HTMLInputElement,
  optAutoFunnel: document.getElementById("opt-auto-funnel") as HTMLInputElement,
  quitAppBtn: document.getElementById("quit-app-btn") as HTMLButtonElement,
  connUrl: document.getElementById("conn-url") as HTMLElement,
  connClientId: document.getElementById("conn-client-id") as HTMLElement,
  connClientSecret: document.getElementById("conn-client-secret") as HTMLElement,
  connAdminPw: document.getElementById("conn-admin-pw") as HTMLElement,
  connBearer: document.getElementById("conn-bearer") as HTMLElement,
  skillDialog: document.getElementById("skill-dialog") as HTMLDialogElement,
  skillDialogTitle: document.getElementById("skill-dialog-title") as HTMLHeadingElement,
  skillDialogMeta: document.getElementById("skill-dialog-meta") as HTMLParagraphElement,
  skillDialogBody: document.getElementById("skill-dialog-body") as HTMLPreElement,
  skillCloseBtn: document.getElementById("skill-close-btn") as HTMLButtonElement,
};

function folderBasename(dirPath: string): string {
  const clean = dirPath.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || dirPath;
}

function maskSecret(val: string): string {
  if (revealSecrets || val.length <= 6) return val;
  return `${val.slice(0, 4)}${"*".repeat(Math.min(12, Math.max(4, val.length - 4)))}`;
}

function renderWorkspaceMenu(state: MediatorState): void {
  el.workspaceMenu.innerHTML = "";
  for (const dir of state.recentWorkspaces) {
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
    el.workspaceMenu.appendChild(btn);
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

function renderActivities(activities: ActivityEntry[], sessionEstablished: boolean): void {
  el.newSessionBtn.hidden = activeTab !== "activity" || (!sessionEstablished && activities.length === 0);
  if (activities.length === 0) {
    el.activityList.innerHTML = `<div class="empty-state">No tool calls yet.</div>`;
    return;
  }

  el.activityList.innerHTML = "";
  for (const act of activities) {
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

    summary.append(timeEl, toolEl, sumEl, outcome);

    const detailBody = document.createElement("div");
    detailBody.className = "activity-detail";
    const dur = typeof act.durationMs === "number" ? `Duration: ${act.durationMs}ms\n` : "";
    const det = act.detail ? `\nResult:\n${act.detail}` : "";
    detailBody.textContent = `${dur}Arguments:\n${act.argsJson}${det}`;

    details.append(summary, detailBody);
    el.activityList.appendChild(details);
  }
}

function renderSkills(skills: SkillSummary[]): void {
  el.skillsCount.textContent = String(skills.length);
  const q = skillFilter.trim().toLowerCase().replace(/^\/+/, "");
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
    const row = document.createElement("button");
    row.type = "button";
    row.className = "skill-row";

    const top = document.createElement("div");
    top.className = "skill-row-top";

    const cmd = document.createElement("span");
    cmd.className = "skill-cmd";
    cmd.textContent = `/${s.name}`;

    const src = document.createElement("span");
    src.className = "skill-source";
    src.textContent = s.source;

    top.append(cmd, src);

    const desc = document.createElement("div");
    desc.className = "skill-desc";
    desc.textContent = s.description || s.skillPath;

    row.append(top, desc);
    row.addEventListener("click", async () => {
      const doc = await window.piMcp.readSkillDocument(s.name);
      if (!doc) return;
      el.skillDialogTitle.textContent = `/${doc.name}`;
      el.skillDialogMeta.textContent = `${doc.source} | ${doc.skillPath}`;
      el.skillDialogBody.textContent = doc.content;
      el.skillDialog.showModal();
    });
    el.skillsList.appendChild(row);
  }
}

function renderSettingsValues(state: MediatorState): void {
  el.connUrl.textContent = state.connection.mcpUrl;
  el.connUrl.dataset.rawValue = state.connection.mcpUrl;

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

  document.querySelectorAll<HTMLButtonElement>(".theme-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.theme === state.theme);
  });
}

function render(state: MediatorState): void {
  currentState = state;
  document.documentElement.dataset.theme = state.resolvedDark ? "dark" : "light";

  el.workspaceLabel.textContent = folderBasename(state.rootDir);
  el.workspaceBtn.title = state.rootDir;
  renderWorkspaceMenu(state);

  el.boundaryLabel.textContent = state.unrestricted ? "Full PC" : "Jailed";
  el.boundaryBtn.classList.toggle("active-warn", state.unrestricted);

  const isTransitioning = state.tunnelState === "starting" || state.tunnelState === "stopping";
  el.funnelBtn.disabled = isTransitioning;
  el.funnelSpinner.hidden = !isTransitioning;
  el.funnelBtn.classList.toggle("is-live", state.tunnelState === "live");
  if (state.tunnelState === "starting") {
    el.funnelBtnLabel.textContent = "Starting...";
  } else if (state.tunnelState === "stopping") {
    el.funnelBtnLabel.textContent = "Stopping...";
  } else if (state.tunnelState === "live") {
    el.funnelBtnLabel.textContent = "Stop Funnel";
  } else {
    el.funnelBtnLabel.textContent = "Start Funnel";
  }

  if (state.tunnelState === "error" && state.tunnelError) {
    el.errorBanner.hidden = false;
    el.errorBannerText.textContent = state.tunnelError;
  } else {
    el.errorBanner.hidden = true;
  }

  document.querySelectorAll<HTMLButtonElement>(".seg-btn").forEach((btn) => {
    btn.setAttribute("aria-checked", String(btn.dataset.mode === state.securityMode));
  });
  el.securitySummary.textContent = SECURITY_DESCRIPTIONS[state.securityMode];

  renderApprovals(state.pendingApprovals);
  renderActivities(state.activities, state.sessionEstablished);
  renderSkills(state.skills);
  renderSettingsValues(state);
}

function switchTab(tab: "activity" | "skills"): void {
  activeTab = tab;
  el.tabActivity.classList.toggle("active", tab === "activity");
  el.tabSkills.classList.toggle("active", tab === "skills");
  el.tabActivity.setAttribute("aria-selected", String(tab === "activity"));
  el.tabSkills.setAttribute("aria-selected", String(tab === "skills"));
  el.panelActivity.hidden = tab !== "activity";
  el.panelSkills.hidden = tab !== "skills";
  el.skillSearchInput.hidden = tab !== "skills";
  if (currentState) {
    el.newSessionBtn.hidden =
      tab !== "activity" || (!currentState.sessionEstablished && currentState.activities.length === 0);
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

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !el.workspaceMenu.hidden) {
    el.workspaceMenu.hidden = true;
    el.workspaceBtn.setAttribute("aria-expanded", "false");
    el.workspaceBtn.focus();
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

el.errorRetryBtn.addEventListener("click", async () => {
  render(await window.piMcp.startFunnel());
});

document.querySelectorAll<HTMLButtonElement>(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const mode = btn.dataset.mode as SecurityMode;
    render(await window.piMcp.setSecurityMode(mode));
  });
});

el.tabActivity.addEventListener("click", () => switchTab("activity"));
el.tabSkills.addEventListener("click", () => switchTab("skills"));

el.newSessionBtn.addEventListener("click", async () => {
  render(await window.piMcp.newSession());
});

el.skillSearchInput.addEventListener("input", () => {
  skillFilter = el.skillSearchInput.value;
  if (currentState) renderSkills(currentState.skills);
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

document.querySelectorAll<HTMLButtonElement>(".theme-pill").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const theme = btn.dataset.theme as ThemeMode;
    render(await window.piMcp.setTheme(theme));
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

setInterval(() => {
  if (currentState && currentState.pendingApprovals.length > 0) {
    updateApprovalTimers(currentState.pendingApprovals);
  }
}, 1000);

window.piMcp.onStateChange((state) => render(state));
void window.piMcp.getState().then((state) => render(state));
