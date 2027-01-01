import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Config } from "../src/main/config";
import { FlightRecorder, redactSecrets } from "../src/main/flight_recorder";
import { SkillRegistry } from "../src/main/skills";
import { PiToolset } from "../src/main/tools";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeToolset(opts: {
  rootDir: string;
  dataDir?: string;
  readOnly?: boolean;
  unrestricted?: boolean;
}): { toolset: PiToolset; config: Config; dataDir: string } {
  const dataDir = opts.dataDir ?? makeTempDir("pimcp-s3-data-");
  const config = new Config(
    {
      dataDir,
      rootDir: opts.rootDir,
      readOnly: opts.readOnly ?? false,
      unrestricted: opts.unrestricted ?? false,
      includeGlobalAgentsSkills: false,
    },
    false,
  );
  const skills = new SkillRegistry({
    workspaceRoot: opts.rootDir,
    includeGlobalAgentsSkills: false,
    geminiHome: path.join(dataDir, "gemini-empty"),
    agentsHome: path.join(dataDir, "agents-empty"),
  });
  const toolset = new PiToolset(config, skills);
  return { toolset, config, dataDir };
}

test("BH3-001: edit preserves literal $$, $&, $`, and $' tokens in newText", async () => {
  const rootDir = makeTempDir("pimcp-bh3-001-");
  const { toolset, dataDir } = makeToolset({ rootDir, unrestricted: false });
  try {
    const filePath = path.join(rootDir, "sample.sh");
    fs.writeFileSync(filePath, "prefix PLACEHOLDER suffix\n", "utf-8");

    const replacement = "pid=$$ match=$& before=$` after=$'";
    const res = await toolset.callTool(
      "edit",
      { path: "sample.sh", oldText: "PLACEHOLDER", newText: replacement },
      { workspaceEpoch: 1 },
    );
    assert.ok(!res.isError, `edit failed: ${JSON.stringify(res.content)}`);
    const content = fs.readFileSync(filePath, "utf-8");
    assert.equal(content, `prefix ${replacement} suffix\n`);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("BH3-002: screenshot with save_path is blocked in read-only mode", async () => {
  const rootDir = makeTempDir("pimcp-bh3-002-");
  const { toolset, dataDir } = makeToolset({ rootDir, readOnly: true, unrestricted: false });
  try {
    const targetPath = path.join(rootDir, "out.png");
    const res = await toolset.callTool(
      "screenshot",
      { save_path: targetPath },
      { workspaceEpoch: 1 },
    );
    assert.equal(res.isError, true);
    const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    assert.match(text, /read-only mode/i);
    assert.equal(fs.existsSync(targetPath), false);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("BH3-003: resolvePath blocks symlink/junction escape in jailed mode", () => {
  const rootDir = makeTempDir("pimcp-bh3-003-root-");
  const outsideDir = makeTempDir("pimcp-bh3-003-out-");
  const { toolset, dataDir } = makeToolset({ rootDir, unrestricted: false });
  try {
    const secretFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(secretFile, "top-secret", "utf-8");

    const linkPath = path.join(rootDir, "escape-link");
    fs.symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");

    assert.throws(() => toolset.resolvePath("escape-link/secret.txt"), /outside workspace root/i);
    assert.throws(() => toolset.resolvePath("escape-link/new-dir/new-file.txt"), /outside workspace root/i);

    const allowed = toolset.resolvePath("inside/file.txt");
    assert.equal(allowed, path.join(rootDir, "inside", "file.txt"));
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("BH3-004: SkillRegistry.readSkill blocks symlink escape from skill.baseDir", () => {
  const rootDir = makeTempDir("pimcp-bh3-004-root-");
  const outsideDir = makeTempDir("pimcp-bh3-004-out-");
  const dataDir = makeTempDir("pimcp-bh3-004-data-");
  try {
    const skillDir = path.join(rootDir, ".agents", "skills", "demo-skill");
    const refsDir = path.join(skillDir, "references");
    fs.mkdirSync(refsDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo\n---\n# Demo\n",
      "utf-8",
    );
    fs.writeFileSync(path.join(refsDir, "safe.md"), "safe content", "utf-8");
    fs.writeFileSync(path.join(outsideDir, "leak.md"), "secret content", "utf-8");

    const linkDir = path.join(refsDir, "escape");
    fs.symlinkSync(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

    const skills = new SkillRegistry({
      workspaceRoot: rootDir,
      includeGlobalAgentsSkills: false,
      geminiHome: path.join(dataDir, "gemini-empty"),
      agentsHome: path.join(dataDir, "agents-empty"),
    });

    const okDoc = skills.readSkill("demo-skill", "references/safe.md");
    assert.ok(okDoc);
    assert.equal(okDoc.content, "safe content");

    assert.throws(() => skills.readSkill("demo-skill", "references/escape/leak.md"), /escapes skill directory/i);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("BH3-005: spawnShell caps stdout and stderr at 2 MB with truncation note", async () => {
  const rootDir = makeTempDir("pimcp-bh3-005-");
  const { toolset, dataDir } = makeToolset({ rootDir, unrestricted: false });
  try {
    const res = await toolset.callTool(
      "bash",
      {
        commands: [
          `node -e "process.stdout.write('A'.repeat(2600000)); process.stderr.write('B'.repeat(2600000));"`,
        ],
      },
      { workspaceEpoch: 1 },
    );
    assert.ok(!res.isError, `bash failed: ${JSON.stringify(res.content)}`);
    const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    // Output may be tailed by _formatSingleExecOutput; check the recorded boundary or direct text
    // At minimum, verify either the truncation marker appears in the formatted output or the saved log.
    const matchLog = text.match(/Full log saved to:\s*(.+?)\]/);
    const fullText = matchLog && fs.existsSync(matchLog[1])
      ? fs.readFileSync(matchLog[1], "utf-8")
      : text;
    if (matchLog && fs.existsSync(matchLog[1])) {
      fs.rmSync(matchLog[1], { force: true });
    }
    assert.match(fullText, /\[truncated: stdout exceeded 2 MB limit\]/);
    assert.match(fullText, /\[truncated: stderr exceeded 2 MB limit\]/);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("BH3-006: atomicWriteText handles concurrent writes and cleans up .tmp on failure", async () => {
  const rootDir = makeTempDir("pimcp-bh3-006-");
  const { toolset, dataDir } = makeToolset({ rootDir, unrestricted: false });
  try {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        toolset.callTool(
          "write",
          { path: "concurrent.txt", content: `payload-${i}\n` },
          { workspaceEpoch: 1 },
        ),
      ),
    );
    for (const r of results) {
      assert.ok(!r.isError, `concurrent write failed: ${JSON.stringify(r.content)}`);
    }
    const finalText = fs.readFileSync(path.join(rootDir, "concurrent.txt"), "utf-8");
    assert.match(finalText, /^payload-\d+\n$/);

    // Target is a directory -> renameSync fails -> .tmp must be cleaned up
    const dirTarget = path.join(rootDir, "is-a-dir");
    fs.mkdirSync(dirTarget);
    const failRes = await toolset.callTool(
      "write",
      { path: "is-a-dir", content: "cannot overwrite dir" },
      { workspaceEpoch: 1 },
    );
    assert.equal(failRes.isError, true);

    const leftovers = fs.readdirSync(rootDir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("BH3-008: FlightRecorder redacts secrets across boundary, trace, blob, and crash files", () => {
  const logsDir = makeTempDir("pimcp-bh3-008-");
  try {
    const redacted = redactSecrets(
      "Authorization: Bearer abc.def_123 pimcp_tok999 MY_API_KEY=sk_live_secret APP_SECRET=s3cr3t API_TOKEN=t0k DB_PASSWORD=pw123",
    );
    assert.equal(redacted.includes("abc.def_123"), false);
    assert.equal(redacted.includes("pimcp_tok999"), false);
    assert.equal(redacted.includes("sk_live_secret"), false);
    assert.equal(redacted.includes("s3cr3t"), false);
    assert.equal(redacted.includes("t0k"), false);
    assert.equal(redacted.includes("pw123"), false);

    const rec = new FlightRecorder(logsDir);
    rec.boundary("shell_exec", {
      command: "export OPENAI_API_KEY=sk_secret_value; curl -H 'Authorization: Bearer tok_xyz'",
      token: "pimcp_rawtoken123",
    });
    const t1 = fs.readFileSync(rec.tier1File, "utf-8");
    assert.equal(t1.includes("sk_secret_value"), false);
    assert.equal(t1.includes("tok_xyz"), false);
    assert.equal(t1.includes("pimcp_rawtoken123"), false);
    assert.match(t1, /\[REDACTED\]/);

    // Large payload spilled to blob must also be redacted
    rec.boundary("large_exec", {
      secret: "MY_PASSWORD=supersecretpw",
      pad: "x".repeat(1_100_000),
    });
    const blobs = fs.readdirSync(logsDir).filter((f) => f.startsWith("blob_") && f.endsWith(".bin"));
    assert.equal(blobs.length, 1);
    const blobData = fs.readFileSync(path.join(logsDir, blobs[0]), "utf-8");
    assert.equal(blobData.includes("supersecretpw"), false);
    assert.match(blobData, /MY_PASSWORD=\[REDACTED\]/);

    const crashFile = rec.lockCrashScene("test", new Error("failed with MY_TOKEN=crashsecret"));
    const crashData = fs.readFileSync(crashFile, "utf-8");
    assert.equal(crashData.includes("crashsecret"), false);
    assert.match(crashData, /MY_TOKEN=\[REDACTED\]/);
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test("BH3-009: FlightRecorder prunes stale PID logs/blobs and rotates oversized trace_<pid>.log", () => {
  const logsDir = makeTempDir("pimcp-bh3-009-");
  try {
    fs.writeFileSync(path.join(logsDir, "boundary_999999.log"), "old", "utf-8");
    fs.writeFileSync(path.join(logsDir, "trace_999999.log"), "old", "utf-8");
    const now = Date.now();
    for (let i = 0; i < 25; i += 1) {
      const p = path.join(logsDir, `blob_999999_${now}_${i}.bin`);
      fs.writeFileSync(p, `blob-${i}`, "utf-8");
      const ts = (now - (30 - i) * 1000) / 1000;
      fs.utimesSync(p, ts, ts);
    }

    const rec = new FlightRecorder(logsDir);
    const filesAfterInit = fs.readdirSync(logsDir);
    assert.equal(filesAfterInit.includes("boundary_999999.log"), false);
    assert.equal(filesAfterInit.includes("trace_999999.log"), false);
    const remainingBlobs = filesAfterInit.filter((f) => f.startsWith("blob_") && f.endsWith(".bin"));
    assert.equal(remainingBlobs.length, 20);

    // Simulate oversized trace_<pid>.log by stubbing statSync temporarily
    const mutableFs = fs as unknown as { statSync: typeof fs.statSync };
    const origStatSync = mutableFs.statSync;
    mutableFs.statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === rec.tier2File) {
        return { size: 51 * 1024 * 1024, mtimeMs: Date.now() } as fs.Stats;
      }
      return (origStatSync as (...a: unknown[]) => fs.Stats)(p, ...rest);
    }) as typeof fs.statSync;
    try {
      rec.trace("test_fn", ["arg1"]);
    } finally {
      mutableFs.statSync = origStatSync;
    }
    assert.equal(fs.existsSync(`${rec.tier2File}.1`), true);
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test("BH3-010: formatActiveAutoBackgroundNote isolates tasks by agentId", async () => {
  const rootDir = makeTempDir("pimcp-bh3-010-");
  const { toolset, dataDir } = makeToolset({ rootDir, unrestricted: false });
  const taskA = toolset.tasks.start({
    command: `node -e "setTimeout(() => {}, 5000)"`,
    shell: "bash",
    exe: process.execPath,
    args: ["-e", "setTimeout(() => {}, 5000)"],
    cwd: os.tmpdir(),
    env: process.env,
    timeoutMs: 10_000,
    ownerAgentId: "agent-a",
  });
  taskA.autoBackgrounded = true;
  try {
    const noteForB = toolset.tasks.formatActiveAutoBackgroundNote("task_other", "agent-b");
    assert.equal(noteForB, "");

    const noteForA = toolset.tasks.formatActiveAutoBackgroundNote("task_other", "agent-a");
    assert.match(noteForA, new RegExp(taskA.id));
  } finally {
    if (taskA.pid) {
      try {
        process.kill(taskA.pid);
      } catch {
        // already exited
      }
    }
    taskA.kill();
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("BH3-011: find with pattern '**/*.ts' matches both root and nested files", async () => {
  const rootDir = makeTempDir("pimcp-bh3-011-");
  const { toolset, dataDir } = makeToolset({ rootDir, unrestricted: false });
  try {
    fs.writeFileSync(path.join(rootDir, "index.ts"), "export {};\n", "utf-8");
    fs.mkdirSync(path.join(rootDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "src", "main.ts"), "export {};\n", "utf-8");
    fs.writeFileSync(path.join(rootDir, "README.md"), "# readme\n", "utf-8");

    const res = await toolset.callTool("find", { pattern: "**/*.ts" }, { workspaceEpoch: 1 });
    assert.ok(!res.isError);
    const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    assert.match(text, /index\.ts/);
    assert.match(text, /src\/main\.ts/);
    assert.equal(text.includes("README.md"), false);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("BH3-012: SkillRegistry.refresh and _findUpwards survive statSync throwing", () => {
  const rootDir = makeTempDir("pimcp-bh3-012-root-");
  const dataDir = makeTempDir("pimcp-bh3-012-data-");
  const mutableFs = fs as unknown as { statSync: typeof fs.statSync };
  const origStatSync = mutableFs.statSync;
  try {
    const badSkill = path.join(rootDir, ".agents", "skills", "bad-skill");
    const goodSkill = path.join(rootDir, ".agents", "skills", "good-skill");
    fs.mkdirSync(badSkill, { recursive: true });
    fs.mkdirSync(goodSkill, { recursive: true });
    const badFile = path.join(badSkill, "SKILL.md");
    fs.writeFileSync(badFile, "---\nname: bad-skill\ndescription: Bad\n---\n", "utf-8");
    fs.writeFileSync(
      path.join(goodSkill, "SKILL.md"),
      "---\nname: good-skill\ndescription: Good\n---\n",
      "utf-8",
    );

    const agentsFile = path.join(rootDir, "AGENTS.md");
    fs.writeFileSync(agentsFile, "# Agents\n", "utf-8");

    mutableFs.statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
      const s = String(p);
      if (s === badFile || s === agentsFile) {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return (origStatSync as (...a: unknown[]) => fs.Stats)(p, ...rest);
    }) as typeof fs.statSync;

    const skills = new SkillRegistry({
      workspaceRoot: rootDir,
      includeGlobalAgentsSkills: false,
      geminiHome: path.join(dataDir, "gemini-empty"),
      agentsHome: path.join(dataDir, "agents-empty"),
    });

    const names = skills.listSkills().map((s) => s.name);
    assert.ok(names.includes("good-skill"));
    assert.equal(names.includes("bad-skill"), false);

    const directives = skills.listDetectedDirectives({
      workspaceRoot: rootDir,
      instructions: {
        customHook: "",
        includeGlobalGeminiMd: false,
        includeWorkspaceAgentsMd: true,
        includeJournalSummary: false,
        customFiles: [],
      },
    });
    assert.equal(directives.length, 0);
  } finally {
    mutableFs.statSync = origStatSync;
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
