import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  InstructionSourceSummary,
  InstructionsConfig,
  SecurityMode,
  SkillDocument,
  SkillSource,
  SkillSummary,
} from "../shared/types";

export interface SkillDiscoveryOptions {
  workspaceRoot: string;
  includeGlobalAgentsSkills: boolean;
  geminiHome?: string;
  agentsHome?: string;
}

const SOURCE_PRIORITY: Record<SkillSource, number> = {
  workspace: 4,
  personal: 3,
  plugin: 2,
  global: 1,
};

export function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    return { name: fallbackName, description: "" };
  }
  const yaml = match[1];
  const lines = yaml.split(/\r?\n/);

  let name = fallbackName;
  let description = "";

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const nameMatch = line.match(/^name:\s*(.+?)\s*$/);
    if (nameMatch) {
      name = stripQuotes(nameMatch[1]);
      continue;
    }

    const descMatch = line.match(/^description:\s*(.*)$/);
    if (descMatch) {
      const rest = descMatch[1].trim();
      if (rest === ">-" || rest === ">" || rest === "|-" || rest === "|") {
        const blockLines: string[] = [];
        for (let j = i + 1; j < lines.length; j += 1) {
          const next = lines[j];
          if (/^[a-zA-Z0-9_-]+:\s*/.test(next) && !/^\s/.test(next)) {
            break;
          }
          if (!next.trim()) {
            continue;
          }
          blockLines.push(next.trim());
          i = j;
        }
        description = blockLines.join(" ");
      } else {
        description = stripQuotes(rest);
      }
    }
  }

  return {
    name: name.trim() || fallbackName,
    description: description.replace(/\s+/g, " ").trim(),
  };
}

function stripQuotes(s: string): string {
  const trimmed = s.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function safeIsFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function collectSkillDir(containerDir: string, source: SkillSource, out: SkillSummary[]): void {
  for (const entry of safeReaddir(containerDir)) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const baseDir = path.join(containerDir, entry.name);
    const skillPath = path.join(baseDir, "SKILL.md");
    if (!safeIsFile(skillPath)) continue;
    try {
      const raw = fs.readFileSync(skillPath, "utf-8");
      const meta = parseSkillFrontmatter(raw, entry.name);
      out.push({
        name: meta.name,
        description: meta.description,
        source,
        skillPath,
        baseDir,
      });
    } catch {
      // ignore unreadable skill file
    }
  }
}

function getOsDisplayLabel(): string {
  if (process.platform === "win32") {
    return `Windows (${process.arch})`;
  }
  if (process.platform === "darwin") {
    return `macOS (${process.arch})`;
  }
  try {
    if (fs.existsSync("/etc/os-release")) {
      const osRel = fs.readFileSync("/etc/os-release", "utf-8");
      const m = osRel.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
      if (m && m[1]) {
        return `Linux - ${m[1].trim()} (${process.arch})`;
      }
    }
  } catch {
    // ignore
  }
  return `Linux (${process.arch})`;
}

export class SkillRegistry {
  private skillsByKey = new Map<string, SkillSummary>();
  private orderedSkills: SkillSummary[] = [];
  private geminiHome: string;
  private agentsHome: string;

  constructor(opts: SkillDiscoveryOptions) {
    this.geminiHome = opts.geminiHome ?? path.join(os.homedir(), ".gemini");
    this.agentsHome = opts.agentsHome ?? path.join(os.homedir(), ".agents");
    this.refresh(opts.workspaceRoot, opts.includeGlobalAgentsSkills);
  }

  public refresh(workspaceRoot: string, includeGlobalAgentsSkills: boolean): SkillSummary[] {
    const discovered: SkillSummary[] = [];

    // 1. Workspace skills
    collectSkillDir(path.join(workspaceRoot, ".agents", "skills"), "workspace", discovered);
    collectSkillDir(path.join(workspaceRoot, ".gemini", "skills"), "workspace", discovered);

    // 2. Personal skills (~/.gemini/config/skills)
    collectSkillDir(path.join(this.geminiHome, "config", "skills"), "personal", discovered);

    // 3. Plugin skills (~/.gemini/config/plugins/*/skills/*)
    const pluginsDir = path.join(this.geminiHome, "config", "plugins");
    for (const pluginEntry of safeReaddir(pluginsDir)) {
      if (!pluginEntry.isDirectory() || pluginEntry.name.startsWith(".")) continue;
      const pluginSkillsDir = path.join(pluginsDir, pluginEntry.name, "skills");
      const directSkill = path.join(pluginSkillsDir, "SKILL.md");
      if (safeIsFile(directSkill)) {
        try {
          const raw = fs.readFileSync(directSkill, "utf-8");
          const meta = parseSkillFrontmatter(raw, pluginEntry.name);
          discovered.push({
            name: meta.name,
            description: meta.description,
            source: "plugin",
            skillPath: directSkill,
            baseDir: pluginSkillsDir,
          });
        } catch {
          // ignore
        }
      }
      collectSkillDir(pluginSkillsDir, "plugin", discovered);
    }

    // 4. Optional global ~/.agents/skills
    if (includeGlobalAgentsSkills) {
      collectSkillDir(path.join(this.agentsHome, "skills"), "global", discovered);
    }

    const deduped = new Map<string, SkillSummary>();
    for (const skill of discovered) {
      const key = skill.name.toLowerCase();
      const existing = deduped.get(key);
      if (!existing || SOURCE_PRIORITY[skill.source] > SOURCE_PRIORITY[existing.source]) {
        deduped.set(key, skill);
      }
    }

    this.skillsByKey = deduped;
    this.orderedSkills = Array.from(deduped.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    return this.orderedSkills;
  }

  public listSkills(): SkillSummary[] {
    return this.orderedSkills;
  }

  public findSkill(rawName: string): SkillSummary | undefined {
    const clean = rawName.trim().replace(/^skill:\s*/i, "").replace(/^\/+/, "").toLowerCase();
    return this.skillsByKey.get(clean);
  }

  public readSkill(rawName: string, referencePath?: string): SkillDocument | null {
    const skill = this.findSkill(rawName);
    if (!skill) return null;

    let targetFile = skill.skillPath;
    if (referencePath && referencePath.trim()) {
      const rel = referencePath.trim().replace(/^[/\\]+/, "");
      const candidate = path.resolve(skill.baseDir, rel);
      const baseResolved = path.resolve(skill.baseDir);
      let baseReal = baseResolved;
      try {
        baseReal = fs.realpathSync(baseResolved);
      } catch {
        baseReal = baseResolved;
      }
      let candReal = candidate;
      try {
        candReal = fs.realpathSync(candidate);
      } catch {
        candReal = candidate;
      }
      const cmpBase = process.platform === "win32" ? baseReal.toLowerCase() : baseReal;
      const cmpCand = process.platform === "win32" ? candReal.toLowerCase() : candReal;
      const prefix = cmpBase.endsWith(path.sep) ? cmpBase : cmpBase + path.sep;
      if (cmpCand !== cmpBase && !cmpCand.startsWith(prefix)) {
        throw new Error(`Reference path '${referencePath}' escapes skill directory '${skill.name}'.`);
      }
      if (!safeIsFile(candReal)) {
        throw new Error(`Skill reference file not found: ${referencePath}`);
      }
      targetFile = candReal;
    }

    const content = fs.readFileSync(targetFile, "utf-8");
    const references = this._listRelativeRefs(skill.baseDir);
    return {
      ...skill,
      content,
      references,
    };
  }

  private _listRelativeRefs(baseDir: string): string[] {
    const out: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 3 || out.length >= 60) return;
      for (const entry of safeReaddir(dir)) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          const rel = path.relative(baseDir, full).replace(/\\/g, "/");
          if (rel.toLowerCase() !== "skill.md") {
            out.push(rel);
          }
        }
      }
    };
    walk(baseDir, 0);
    return out.sort();
  }

  public listDetectedDirectives(opts: {
    workspaceRoot: string;
    instructions: InstructionsConfig;
  }): InstructionSourceSummary[] {
    const out: InstructionSourceSummary[] = [];

    const globalGemini = path.join(this.geminiHome, "config", "GEMINI.md");
    if (fs.existsSync(globalGemini)) {
      try {
        out.push({
          id: "global",
          label: "Global Directives (GEMINI.md)",
          path: globalGemini,
          enabled: opts.instructions.includeGlobalGeminiMd,
          bytes: fs.statSync(globalGemini).size,
        });
      } catch {
        // ignore
      }
    }

    for (const ctxName of ["AGENTS.md", "GEMINI.md", "CLAUDE.md"]) {
      const ctxPath = this._findUpwards(opts.workspaceRoot, ctxName, 2);
      if (ctxPath) {
        try {
          out.push({
            id: "workspace",
            label: `Workspace Directives (${ctxName})`,
            path: ctxPath,
            enabled: opts.instructions.includeWorkspaceAgentsMd,
            bytes: fs.statSync(ctxPath).size,
          });
        } catch {
          // ignore
        }
        break;
      }
    }

    const journalPath = this._findUpwards(opts.workspaceRoot, "journal.md", 3);
    if (journalPath) {
      try {
        out.push({
          id: "journal",
          label: "Journal Summary (journal.md)",
          path: journalPath,
          enabled: opts.instructions.includeJournalSummary,
          bytes: fs.statSync(journalPath).size,
        });
      } catch {
        // ignore
      }
    }

    for (const customPath of opts.instructions.customFiles) {
      let bytes = 0;
      try {
        if (fs.existsSync(customPath)) {
          bytes = fs.statSync(customPath).size;
        }
      } catch {
        bytes = 0;
      }
      out.push({
        id: "custom",
        label: path.basename(customPath),
        path: customPath,
        enabled: true,
        bytes,
      });
    }

    return out;
  }

  public buildEstablishPayload(opts: {
    workspaceRoot: string;
    securityMode: SecurityMode;
    unrestricted: boolean;
    workspaceEpoch: number;
    instructions?: InstructionsConfig;
    mutedSkills?: string[];
  }): string {
    const instr: InstructionsConfig = opts.instructions ?? {
      customHook: "",
      includeGlobalGeminiMd: true,
      includeWorkspaceAgentsMd: true,
      includeJournalSummary: true,
      customFiles: [],
    };
    const mutedSet = new Set((opts.mutedSkills ?? []).map((s) => s.toLowerCase()));

    const sections: string[] = [];
    const accessLabel = opts.unrestricted
      ? `UNRESTRICTED FULL PC (default cwd: ${opts.workspaceRoot})`
      : `JAILED TO WORKSPACE: ${opts.workspaceRoot}`;

    const isWin = process.platform === "win32";
    const cliExamples = isWin
      ? "`web-xray`, `ce`, `rg`, `git`, `wt`, `reac`, `sa`, `fleditor`"
      : "`rg`, `git`, `web-xray`, `reac`, `sa`, `fleditor`";
    const elevationRule = isWin
      ? "pass `elevated: true` on `bash` when UAC Admin rights are needed."
      : "pass `elevated: true` on `bash` when root (`pkexec`/`sudo`) privileges are needed.";
    const shellRule = isWin
      ? "6. On Windows PowerShell 5.1, pipe single-quoted here-strings (`@' ... '@ | python -`) instead of multi-line `python -c \"...\"` quoting, and use `;` (not `&&`) when explicitly passing `shell=\"powershell\"`."
      : "6. On Linux, `bash` runs scripts via native `/bin/bash` (UTF-8); use single-quoted heredocs (`python3 - << 'EOF'`) for multi-line scripts.";

    sections.push(
      [
        "# Pi-MCP Session Established (Antigravity CLI-First Parity)",
        `- OS: ${getOsDisplayLabel()}`,
        `- Workspace Root: ${opts.workspaceRoot}`,
        `- Access Mode: ${accessLabel}`,
        `- Security Mode: ${opts.securityMode}`,
        `- Workspace Epoch: ${opts.workspaceEpoch}`,
        "",
        "## Operating Rules",
        `1. Prefer CLI tools executed via \`bash\` (e.g. ${cliExamples}) over slow sequential calls whenever a CLI skill applies.`,
        "2. When the user invokes `skill:/<skill>` or `/<skill>` or a task matches a registered skill below, call `skill(name=\"<skill>\")` first to load its exact CLI instructions before executing commands.",
        "3. Use `read`, `find`, and `grep` for inspecting workspace files; prefer `read` + `edit` (including multi-hunk `edits: [...]`) over rewriting whole files with `write`.",
        "4. Under `turbo-guarded` or `request-review`, mutating or destructive actions may pause for user approval in the Pi-MCP Mediator window. If denied, respect the denial and note any feedback.",
        `5. Avoid slow sequential loops: use \`parallel\` to run independent \`read\`, \`find\`, \`grep\`, \`skill\`, or \`bash\` calls concurrently, or pass \`commands: [...]\` to \`bash\`. Single long \`bash\` commands auto-background after \`wait_ms\` (default 25s) and return a \`task_id\` for \`task(action='wait'|'status'|'kill')\`; ${elevationRule}`,
        shellRule,
      ].join("\n"),
    );

    const trimmedHook = instr.customHook.trim();
    if (trimmedHook) {
      sections.push(`## Custom User Hook Instructions\n${trimmedHook.slice(0, 8000)}`);
    }

    if (instr.includeGlobalGeminiMd) {
      const globalGemini = path.join(this.geminiHome, "config", "GEMINI.md");
      if (fs.existsSync(globalGemini)) {
        try {
          const text = fs.readFileSync(globalGemini, "utf-8").trim().slice(0, 6000);
          if (text) {
            sections.push(`## Global Antigravity Directives (~/.gemini/config/GEMINI.md)\n${text}`);
          }
        } catch {
          // ignore
        }
      }
    }

    if (instr.includeWorkspaceAgentsMd) {
      for (const ctxName of ["AGENTS.md", "GEMINI.md", "CLAUDE.md"]) {
        const ctxPath = this._findUpwards(opts.workspaceRoot, ctxName, 2);
        if (ctxPath) {
          try {
            const text = fs.readFileSync(ctxPath, "utf-8").trim().slice(0, 6000);
            if (text) {
              sections.push(`## Workspace Directives (${ctxPath})\n${text}`);
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }

    if (instr.includeJournalSummary) {
      const journalPath = this._findUpwards(opts.workspaceRoot, "journal.md", 3);
      if (journalPath) {
        try {
          const raw = fs.readFileSync(journalPath, "utf-8");
          const summaryMatch = raw.match(/(##\s*(?:4\.\s*)?(?:Rolling\s+)?(?:Ground-Truth\s+)?Summary[\s\S]*)$/i);
          const excerpt = (summaryMatch ? summaryMatch[1] : raw.slice(-3000)).trim().slice(0, 3000);
          if (excerpt) {
            sections.push(`## Workspace Journal Ground Truth (${journalPath})\n${excerpt}`);
          }
        } catch {
          // ignore
        }
      }
    }

    for (const customPath of instr.customFiles) {
      if (fs.existsSync(customPath)) {
        try {
          const text = fs.readFileSync(customPath, "utf-8").trim().slice(0, 8000);
          if (text) {
            sections.push(`## Attached Instruction File (${customPath})\n${text}`);
          }
        } catch {
          // ignore
        }
      }
    }

    const activeSkills = this.orderedSkills.filter((s) => !mutedSet.has(s.name.toLowerCase()));
    const skillLines = activeSkills.map((s) => {
      const shortDesc = s.description.length > 140 ? `${s.description.slice(0, 137)}...` : s.description;
      return `- /${s.name} [${s.source}]: ${shortDesc || "See SKILL.md"}`;
    });
    const mutedNote =
      mutedSet.size > 0 ? ` (${this.orderedSkills.length - activeSkills.length} muted)` : "";
    sections.push(
      `## Registered CLI Skills (${skillLines.length}${mutedNote})\n` +
        (skillLines.length
          ? skillLines.join("\n")
          : "(No active skills discovered in workspace or ~/.gemini/config)"),
    );

    return sections.join("\n\n");
  }

  private _findUpwards(startDir: string, filename: string, maxLevels: number): string | null {
    let cur = path.resolve(startDir);
    for (let i = 0; i <= maxLevels; i += 1) {
      const candidate = path.join(cur, filename);
      if (safeIsFile(candidate)) {
        return candidate;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }
}
