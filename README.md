# Pi-MCP Mediator

Windows Electron desktop mediator exposing local coding tools, Windows screen capture, and Antigravity CLI skills over Tailscale Funnel with OAuth 2.1 + PKCE and interactive security gating.

## Features

- **Security Posture Switcher**:
  - **Turbo**: Auto-runs all tool calls without confirmation.
  - **Turbo Guarded** (default): Auto-runs safe reads, searches, and routine workspace edits/commands. Pauses for explicit Approve or Deny on destructive commands (`rm -rf`, `Remove-Item -Recurse`, `git reset --hard`, `git push --force`, registry mutations, encoded PowerShell, download-and-execute cradles) and out-of-workspace writes.
  - **Request Review**: Auto-runs workspace reads and searches. Pauses for every `write`, `edit`, `bash`, and `screenshot` call.
- **Antigravity CLI Parity (`establish` + `skill`)**:
  - Strict session and workspace-epoch `establish` gate blocks tool execution until the remote model initializes and ingests `~/.gemini/config/GEMINI.md`, active workspace `AGENTS.md` / `journal.md`, and the registered `/skill` catalog.
  - Exposes personal (`~/.gemini/config/skills`), plugin (`~/.gemini/config/plugins/*/skills`), workspace (`.agents/skills`, `.gemini/skills`), and optional global (`~/.agents/skills`) skills via both the `skill` tool and MCP `prompts/list` + `prompts/get` for `/` commands.
- **Live Workspace & Access Boundary Switching**: Switch project folders or toggle between `Jailed` and `Full PC` access at runtime without restarting the Tailscale Funnel.
- **Credential Compatibility**: Reuses existing `~/.pi-mcp/config.json` and `~/.pi-mcp/oauth_state.json` tokens across restarts.

## Included Tools

| Tool | Role |
| --- | --- |
| `establish` | Loads Antigravity directives, workspace context, and `/skill` registry. Must run first per session or workspace switch. |
| `skill` | Reads any registered skill's `SKILL.md` or sibling reference file even while workspace-jailed. |
| `read` | Reads text files (line-numbered, `offset`/`limit`), lists directories, or returns local images as MCP image blocks. |
| `find` | Recursively lists files matching a glob pattern. |
| `grep` | Searches regex or plain text across files, skipping binaries and build directories. |
| `write` | Creates or overwrites files atomically while preserving CRLF line endings. |
| `edit` | Unique exact-match replacement with unified diff output. |
| `bash` | Runs PowerShell with automatic `cmd.exe` and Git Bash fallback for `&&`, `||`, and Unix utilities (`grep`, `awk`, `sed`). |
| `screenshot` | Captures desktop screens via Electron `desktopCapturer` (with PowerShell fallback) and returns an MCP image block. |

## Development & Packaging

```powershell
npm install
npm test
npm start
npm run dist
```

`npm run dist` builds the standalone portable Windows executable at `dist/Pi-MCP.exe` and unpacked directory at `dist/win-unpacked/Pi-MCP.exe`.
