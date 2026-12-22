# Pi-MCP Mediator (Portable Windows & Linux)

Portable, zero-admin **Windows & Linux** Electron mediator (plus a pure-Node headless CLI) that exposes local coding tools, desktop screen capture, and CLI skills over a public HTTPS tunnel with OAuth 2.1 + PKCE and interactive security gating.

Built to work out of the box on **restricted work/university laptops and Linux desktops/servers** — **no Tailscale, no admin rights, and no installer required**.

## Quick Start (Zero Install)

### Windows
1. Download **`Pi-MCP.exe`** from the [Releases](../../releases/latest) page.
2. Double-click `Pi-MCP.exe`. It runs as a standard user (`asInvoker`, no UAC prompt) and stores preferences in `%USERPROFILE%\.pi-mcp\`.

### Linux (Portable AppImage or Debian `.deb`)
1. Download **`Pi-MCP-Linux-x86_64.AppImage`** (portable, zero-install) or **`Pi-MCP-Linux-amd64.deb`** from the [Releases](../../releases/latest) page.
2. For the AppImage:
   ```bash
   chmod +x Pi-MCP-Linux-x86_64.AppImage
   ./Pi-MCP-Linux-x86_64.AppImage
   ```
   *(On systems where AppArmor restricts Electron's SUID sandbox, pass `--no-sandbox` or install the `.deb` package.)*
3. Preferences and downloaded portable tunnel binaries are stored in `~/.pi-mcp/`.

### Headless Linux / Server CLI (No GUI)
```bash
npm install
npm run start:headless -- --root /path/to/workspace --provider auto
```

### Connecting Your AI Client
By default, **Tunnel provider = Auto** automatically connects a public HTTPS endpoint:
- **Tailscale Funnel** - used first if Tailscale is installed and signed in (on Linux, run `sudo tailscale set --operator=$USER` once for non-root Funnel control).
- **ngrok** - used automatically if an authtoken is saved in Settings, `NGROK_AUTHTOKEN` is set, or a local `ngrok.yml` is detected. Downloads portable `ngrok` into `~/.pi-mcp/bin/` once.
- **Cloudflare Quick Tunnel** (`--protocol http2 --edge-ip-version 4`) - used automatically after a fast 2.5s TCP `7844` reachability pre-check. Downloads portable `cloudflared` into `~/.pi-mcp/bin/` once.
- **SSH Tunnel (`pinggy:443` / `localhost.run`)** - automatic fallback using system `ssh` with zero downloads if port `7844` is blocked or Cloudflare fails.
- **Local** - localhost only (`http://127.0.0.1:3847/mcp`).

Copy the live `https://.../mcp` URL shown right under the top bar (and OAuth credentials inside **Settings**), then paste into Gemini / Claude / ChatGPT.

## Features

- **Zero-Admin Multi-Backend Tunnels**: Switch between `Auto`, `ngrok`, `Cloudflare`, `SSH`, `Tailscale`, and `Local` anytime in Settings. Includes 1-click error-banner fallbacks (`Use ngrok`, `Use SSH (443)`).
- **Security Posture Switcher**:
  - **Turbo**: Auto-runs all tool calls without confirmation.
  - **Turbo Guarded** (default): Auto-runs safe reads, searches, and routine workspace edits/commands. Pauses for Approve/Deny on destructive commands (`rm -rf`, `Remove-Item -Recurse`, `git reset --hard`, `git push --force`, registry mutations, `format D:`, elevated UAC calls) and out-of-workspace writes (with session-scoped **Allow folder** grants).
  - **Request Review**: Auto-runs workspace reads and searches; pauses for every `write`, `edit`, `bash`, and `screenshot` call.
- **CLI Skill Parity (`establish` + `skill`)**:
  - Session-gated `establish` loads custom hook instructions, `~/.gemini/config/GEMINI.md` (if present), workspace `AGENTS.md`/`GEMINI.md`/`CLAUDE.md`, `journal.md` summary, attached `.md` files, and the registered `/skill` catalog.
  - Exposes skills via both the `skill` tool and MCP `prompts/list` + `prompts/get` for `/` commands, with mute/unmute and copy buttons.
- **Strong Windows Shell & Parallel Execution**:
  - Routes PowerShell 5.1 (UTF-8 BOM `.ps1`), `cmd.exe` (with `&&`/`||` fallback even when `shell="powershell"`), and Git Bash (POSIX heredocs & pipes) cleanly.
  - Defaults `PYTHONUTF8=1` and `PYTHONIOENCODING=utf-8` so Python pipe output never crashes with `cp1252` `UnicodeEncodeError`.
  - Runs independent tool calls concurrently via `parallel` and `bash.commands[]`, auto-backgrounds long commands with `task` (`list`/`status`/`wait`/`kill`), and surfaces 1-line reminders for orphaned background tasks.
- **Async Search & Surgical Edits**:
  - Non-blocking async BFS `find`/`grep` (with `rg` fast-path and symlink/junction loop protection).
  - Atomic single or multi-hunk `edit` with CRLF preservation and exact differing-line mismatch diagnostics.

## Included Tools (11)

| Tool | Role |
| --- | --- |
| `establish` | Loads directives, workspace context, and `/skill` registry. Must run first per session or workspace switch. |
| `skill` | Reads any registered skill's `SKILL.md` or sibling reference file even while workspace-jailed. |
| `read` | Reads text files (line-numbered, `offset`/`limit` or `start_line`/`end_line`), lists directories, or returns images as MCP image blocks. |
| `find` | Async BFS glob file discovery (skips binaries/VCS/build dirs and junctions). |
| `grep` | Async regex/text search with `rg` fast-path. |
| `write` | Creates or overwrites files atomically while preserving CRLF line endings. |
| `edit` | Atomic single or multi-hunk exact-match replacement with unified diff output and mismatch line diagnostics. |
| `bash` | PowerShell / CMD / Git Bash runner with `commands[]` parallelism, `wait_ms` auto-backgrounding, and optional `elevated: true`. |
| `task` | Lists, checks, waits on, or kills background shell tasks. |
| `parallel` | Executes multiple independent MCP tool calls concurrently while honoring security policies. |
| `screenshot` | Captures desktop screens via Electron `desktopCapturer` (with PowerShell fallback) and returns an MCP image block. |

## Development & Packaging

```bash
npm install
npm test
npm start
npm run start:headless -- --no-funnel
npm run dist:win    # -> dist/Pi-MCP.exe
npm run dist:linux  # -> dist/Pi-MCP-Linux-*.AppImage & .deb
```

## License

MIT
