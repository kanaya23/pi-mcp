import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ApprovalDecision, ApprovalRequest, SecurityMode } from "../shared/types";

export interface PolicyEvaluation {
  action: "allow" | "ask";
  riskLevel?: "destructive" | "review";
  reason?: string;
  summary?: string;
  allowScopeDir?: string;
}

const DESTRUCTIVE_BASH_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\brm\s+[^\n]*(-[a-z]*[rf]|--recursive|--force)/i,
    reason: "Recursive or forced file deletion (`rm -rf` / `rm -f`)",
  },
  {
    pattern: /\b(remove-item|del|erase|rd|rmdir|ri)\b[^\n]*(-recurse|-force|\s-r\b|\s-f\b)/i,
    reason: "PowerShell recursive/forced removal (`Remove-Item`)",
  },
  {
    pattern: /\b(del|erase)\b[^\n]*(\/[sfq])/i,
    reason: "Windows forced/quiet delete (`del /s /f /q`)",
  },
  {
    pattern: /\b(rd|rmdir)\b[^\n]*(\/s|\/q)/i,
    reason: "Directory tree removal (`rmdir /s`)",
  },
  {
    pattern: /\bclear-content\b/i,
    reason: "File truncation via `Clear-Content`",
  },
  {
    pattern: /\b(diskpart|bcdedit|cipher|vssadmin|wbadmin|bootrec)\b/i,
    reason: "Disk, boot, or shadow-copy system modification",
  },
  {
    pattern: /(?:^|[;&|]\s*)format(?:\.com|\.exe)?\s+[a-z]:/im,
    reason: "Disk formatting or partition wipe command",
  },
  {
    pattern: /\b(format-volume|clear-disk|initialize-disk)\b/i,
    reason: "Disk formatting or partition wipe command",
  },
  {
    pattern: /\breg(\.exe)?\s+(delete|add|import)\b/i,
    reason: "Windows Registry modification (`reg delete/add/import`)",
  },
  {
    pattern: /\b(remove-itemproperty|set-itemproperty|new-itemproperty)\b[^\n]*(hklm:|hkcu:)/i,
    reason: "PowerShell Registry hive mutation",
  },
  {
    pattern: /\b(shutdown|restart-computer|stop-computer)\b/i,
    reason: "System shutdown or restart command",
  },
  {
    pattern: /\b(taskkill\b[^\n]*\/f|stop-process\b[^\n]*-force)\b/i,
    reason: "Forced process termination",
  },
  {
    pattern: /\b(sc(\.exe)?\s+(delete|stop|config)|icacls|takeown|netsh)\b/i,
    reason: "Windows service, permission ACL, or network stack change",
  },
  {
    pattern:
      /\bgit\s+(reset\s+--hard|push\s+[^\n]*(--force|-f\b|--force-with-lease)|clean\s+[^\n]*-[a-z]*f|branch\s+-D|checkout\s+--\s+\.|restore\s+--staged\s+--worktree)/i,
    reason: "Destructive Git history or working-tree operation",
  },
  {
    pattern: /(-verb\s+runas|\bsudo\b|\bpkexec\b|\bdoas\b|\bsu\s+-)/i,
    reason: "Privilege elevation request (`RunAs` / `sudo` / `pkexec` / `doas`)",
  },
  {
    pattern: /\bdd\s+[^\n]*\bof=\/dev\//i,
    reason: "Raw block-device write via `dd of=/dev/...`",
  },
  {
    pattern: /\b(mkfs(?:\.[a-z0-9]+)?|fdisk|parted|wipefs|shred)\b/i,
    reason: "Linux disk formatting, partitioning, or secure wipe command",
  },
  {
    pattern: /\b(chmod|chown)\s+[^\n]*(-R|--recursive)[^\n]*\s+\/(?:\s|$|etc|usr|bin|sbin|lib|boot|var|sys|proc)/i,
    reason: "Recursive permission/ownership change on system directory",
  },
  {
    pattern: /\bsystemctl\s+(stop|disable|mask)\b/i,
    reason: "Stopping or disabling a systemd service",
  },
  {
    pattern: /\b(ufw\s+disable|iptables\s+-F|nft\s+flush)\b/i,
    reason: "Disabling or flushing Linux firewall rules",
  },
  {
    pattern: /\b(reboot|poweroff|halt)\b/i,
    reason: "System reboot or poweroff command",
  },
  {
    pattern: /(^|\s)-(e|ec|enc|encodedcommand)\b/i,
    reason: "Obfuscated PowerShell `-EncodedCommand` invocation",
  },
  {
    pattern: /\b(iex|invoke-expression)\b/i,
    reason: "Dynamic code evaluation (`Invoke-Expression` / `iex`)",
  },
  {
    pattern:
      /(irm|iwr|invoke-webrequest|invoke-restmethod|curl|wget)[^\n]*\|\s*(iex|sh|bash|powershell|pwsh)/i,
    reason: "Remote download-and-execute pipeline",
  },
];

const SENSITIVE_PATH_PATTERNS: RegExp[] = [
  /(^|[\\/])\.git([\\/]|$)/i,
  /(^|[\\/])\.env(\.[^\\/]*)?$/i,
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.gnupg([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.kube([\\/]|$)/i,
  /(^|[\\/])\.gemini[\\/]config[\\/](config\.json|mcp_config\.json)$/i,
  /(^|[\\/])\.pi-mcp([\\/]|$)/i,
  /^[a-z]:\\windows([\\/]|$)/i,
  /^[a-z]:\\program files( \(x86\))?([\\/]|$)/i,
  /^\/(etc|boot|usr|bin|sbin|lib|lib64|root|sys|proc)(\/|$)/,
];

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const resTarget = path.resolve(targetPath);
  const resRoot = path.resolve(rootDir);
  const t = process.platform === "win32" ? resTarget.toLowerCase() : resTarget;
  const r = process.platform === "win32" ? resRoot.toLowerCase() : resRoot;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return t === r || t.startsWith(prefix);
}

function resolveCandidate(rawPath: string, rootDir: string): string {
  if (!rawPath) return rootDir;
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(rootDir, rawPath);
}

function isSensitivePath(resolvedPath: string): boolean {
  return SENSITIVE_PATH_PATTERNS.some((rx) => rx.test(resolvedPath));
}

function normalizePathKey(resolvedPath: string): string {
  const abs = path.resolve(resolvedPath);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function isInsideAnyDir(targetPath: string, dirs?: ReadonlySet<string>): boolean {
  if (!dirs || dirs.size === 0) return false;
  for (const dir of dirs) {
    if (isInsideDir(targetPath, dir)) return true;
  }
  return false;
}

function isFileInSet(targetPath: string, files?: ReadonlySet<string>): boolean {
  if (!files || files.size === 0) return false;
  return files.has(normalizePathKey(targetPath));
}

function scopeDirForReadTarget(target: string): string {
  try {
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      return target;
    }
  } catch {
    // fallback to dirname
  }
  return path.dirname(target);
}

export function detectDestructiveBash(command: string): string | null {
  for (const rule of DESTRUCTIVE_BASH_PATTERNS) {
    if (rule.pattern.test(command)) {
      return rule.reason;
    }
  }
  return null;
}

export function evaluateToolCall(
  toolName: string,
  args: Record<string, unknown>,
  opts: {
    securityMode: SecurityMode;
    rootDir: string;
    unrestricted: boolean;
    sessionAllowedDirs?: ReadonlySet<string>;
    sessionCreatedFiles?: ReadonlySet<string>;
  },
): PolicyEvaluation {
  if (toolName === "establish" || toolName === "skill" || toolName === "parallel") {
    return { action: "allow" };
  }

  if (toolName === "task") {
    const action = String(args.action ?? "list").toLowerCase();
    if (action !== "kill") {
      return { action: "allow" };
    }
    if (opts.securityMode === "turbo" || opts.securityMode === "turbo-guarded") {
      return { action: "allow" };
    }
    return {
      action: "ask",
      riskLevel: "review",
      reason: "Request Review requires approval for `task(action='kill')`",
      summary: `task kill ${String(args.id ?? "")}`,
    };
  }

  if (opts.securityMode === "turbo") {
    return { action: "allow" };
  }

  if (opts.securityMode === "request-review") {
    if (toolName === "read" || toolName === "find" || toolName === "grep") {
      const target = resolveCandidate(String(args.path ?? ""), opts.rootDir);
      if (isInsideDir(target, opts.rootDir) || isInsideAnyDir(target, opts.sessionAllowedDirs)) {
        return { action: "allow" };
      }
      return {
        action: "ask",
        riskLevel: "review",
        reason: "Out-of-workspace read in Request Review mode",
        summary: `${toolName}: ${target}`,
        allowScopeDir: scopeDirForReadTarget(target),
      };
    }

    if (toolName === "bash" && args.elevated === true) {
      return {
        action: "ask",
        riskLevel: "destructive",
        reason:
          process.platform === "win32"
            ? "Administrator (UAC) privilege elevation requested"
            : "Root (pkexec/sudo) privilege elevation requested",
        summary: formatSummary(toolName, args),
      };
    }

    const summary = formatSummary(toolName, args);
    return {
      action: "ask",
      riskLevel: "review",
      reason: `Request Review requires approval for \`${toolName}\``,
      summary,
    };
  }

  // turbo-guarded
  if (toolName === "read" || toolName === "find" || toolName === "grep") {
    return { action: "allow" };
  }

  if (toolName === "screenshot") {
    const rawSavePath = typeof args.save_path === "string" ? args.save_path.trim() : "";
    if (!rawSavePath) {
      return { action: "allow" };
    }
    const target = resolveCandidate(rawSavePath, opts.rootDir);
    if (isSensitivePath(target)) {
      return {
        action: "ask",
        riskLevel: "destructive",
        reason: "Modifying sensitive configuration or credential file",
        summary: `screenshot: ${target}`,
      };
    }
    if (isInsideDir(target, opts.rootDir) || isInsideAnyDir(target, opts.sessionAllowedDirs)) {
      return { action: "allow" };
    }
    return {
      action: "ask",
      riskLevel: "destructive",
      reason: "Writing outside the active workspace root",
      summary: `screenshot: ${target}`,
      allowScopeDir: path.dirname(target),
    };
  }

  if (toolName === "write" || toolName === "edit") {
    const target = resolveCandidate(String(args.path ?? ""), opts.rootDir);
    if (isSensitivePath(target)) {
      return {
        action: "ask",
        riskLevel: "destructive",
        reason: "Modifying sensitive configuration or credential file",
        summary: `${toolName}: ${target}`,
      };
    }
    if (toolName === "edit" && isFileInSet(target, opts.sessionCreatedFiles)) {
      return { action: "allow" };
    }
    if (isInsideDir(target, opts.rootDir) || isInsideAnyDir(target, opts.sessionAllowedDirs)) {
      return { action: "allow" };
    }
    return {
      action: "ask",
      riskLevel: "destructive",
      reason: "Writing outside the active workspace root",
      summary: `${toolName}: ${target}`,
      allowScopeDir: path.dirname(target),
    };
  }

  if (toolName === "bash") {
    const cmdList: string[] = [];
    if (typeof args.command === "string" && args.command.trim()) {
      cmdList.push(args.command);
    }
    if (Array.isArray(args.commands)) {
      for (const c of args.commands) {
        if (typeof c === "string" && c.trim()) cmdList.push(c);
      }
    }
    const combinedPreview = cmdList.join(" ; ");
    if (args.elevated === true) {
      return {
        action: "ask",
        riskLevel: "destructive",
        reason:
          process.platform === "win32"
            ? "Administrator (UAC) privilege elevation requested"
            : "Root (pkexec/sudo) privilege elevation requested",
        summary: combinedPreview.slice(0, 180) || "elevated command",
      };
    }
    const cwd = resolveCandidate(String(args.cwd ?? ""), opts.rootDir);
    if (!isInsideDir(cwd, opts.rootDir) && !isInsideAnyDir(cwd, opts.sessionAllowedDirs)) {
      return {
        action: "ask",
        riskLevel: "destructive",
        reason: "Executing command outside the active workspace root",
        summary: `cwd=${cwd} | ${combinedPreview.slice(0, 120)}`,
        allowScopeDir: cwd,
      };
    }
    for (const cmd of cmdList) {
      const destructiveReason = detectDestructiveBash(cmd);
      if (destructiveReason) {
        return {
          action: "ask",
          riskLevel: "destructive",
          reason: destructiveReason,
          summary: cmd.slice(0, 180),
        };
      }
    }
    return { action: "allow" };
  }

  return { action: "allow" };
}

function formatSummary(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "bash") {
    if (Array.isArray(args.commands) && args.commands.length > 0) {
      return `[${args.commands.length} cmds] ${String(args.commands[0] ?? "").slice(0, 120)}`;
    }
    return String(args.command ?? "").slice(0, 180);
  }
  if (toolName === "write" || toolName === "edit") return String(args.path ?? "");
  if (toolName === "screenshot") return `monitor=${String(args.monitor ?? "all")}`;
  return JSON.stringify(args).slice(0, 160);
}

interface PendingEntry {
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
}

export class ApprovalManager {
  private pending = new Map<string, PendingEntry>();
  private readonly onChange?: () => void;
  private readonly onNewRequest?: (req: ApprovalRequest) => void;

  constructor(callbacks?: {
    onChange?: () => void;
    onNewRequest?: (req: ApprovalRequest) => void;
  }) {
    this.onChange = callbacks?.onChange;
    this.onNewRequest = callbacks?.onNewRequest;
  }

  public listPending(): ApprovalRequest[] {
    return Array.from(this.pending.values()).map((p) => p.request);
  }

  public requestApproval(
    toolName: string,
    args: Record<string, unknown>,
    riskLevel: "destructive" | "review",
    reason: string,
    summary: string,
    timeoutMs = 90_000,
    allowScopeDir?: string,
    agentMeta?: { agentId?: string; agentName?: string },
  ): Promise<ApprovalDecision> {
    const id = crypto.randomBytes(8).toString("hex");
    const createdAt = Date.now();
    const request: ApprovalRequest = {
      id,
      toolName,
      riskLevel,
      reason,
      summary,
      argsPreview: JSON.stringify(args, null, 2),
      allowScopeDir,
      agentId: agentMeta?.agentId,
      agentName: agentMeta?.agentName,
      createdAt,
      expiresAt: createdAt + timeoutMs,
    };

    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.onChange?.();
        resolve({
          approved: false,
          timedOut: true,
          note: `Approval timed out after ${Math.round(timeoutMs / 1000)}s.`,
        });
      }, timeoutMs);

      this.pending.set(id, { request, resolve, timer });
      this.onNewRequest?.(request);
      this.onChange?.();
    });
  }

  public resolveApproval(
    id: string,
    approved: boolean,
    note?: string,
    allowScopeDir?: string,
  ): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    this.onChange?.();
    entry.resolve({
      approved,
      note: note?.trim() || undefined,
      allowScopeDir: allowScopeDir?.trim() || undefined,
    });
    return true;
  }

  public cancelByAgent(agentId: string, reason = "Agent session cancelled."): number {
    if (!agentId) return 0;
    let cancelled = 0;
    for (const [id, entry] of this.pending.entries()) {
      if (entry.request.agentId !== agentId) continue;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve({ approved: false, note: reason });
      cancelled += 1;
    }
    if (cancelled > 0) {
      this.onChange?.();
    }
    return cancelled;
  }

  public cancelAll(reason = "Pi-MCP Mediator stopped."): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve({ approved: false, note: reason });
    }
    this.onChange?.();
  }
}
