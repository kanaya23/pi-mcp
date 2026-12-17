# Pi-MCP — Lightweight Pi.dev-Style Local Agent Harness for Web AI

**Pi-MCP** ports the minimal harness philosophy of [pi.dev](https://pi.dev/) (4 core tools + tiny system prompt + zero bloat) into a **remote MCP Streamable HTTP server** with built-in **OAuth 2.1 + PKCE**, native **image/screenshot support**, and **zero mandatory dependencies** (pure Python 3 stdlib).

Connect **Google Gemini**, **Claude Web/Desktop**, or **ChatGPT** directly to your PC using a **free static HTTPS URL**.

---

## Included Tools (5 Total)

| Tool | What it does |
| --- | --- |
| `read` | Reads text files (line-numbered, `offset`/`limit`, safe truncation) **OR** reads local image files (`.png`, `.jpg`, `.webp`, `.gif`) and sends them directly to the AI as native MCP image blocks. Also lists directories. |
| `write` | Creates or overwrites files (auto-creates parent directories). |
| `edit` | Surgical exact-match search-and-replace (`oldText` -> `newText`) with uniqueness validation and unified diff output. |
| `bash` | Runs shell commands (PowerShell on Windows, `bash`/`sh` on Linux/macOS) with timeout and tail-truncation (full output saved to a temp log if truncated). |
| `screenshot` | Captures your desktop screen and returns it directly as an MCP image block (optional `save_path` & `max_width`). Works with zero pip installs on Windows (native `.NET System.Drawing`) or via optional `Pillow` cross-platform. |

---

## Quickstart (2 Minutes)

### 1. Start the Local Server
Requires **Python 3.10+** (no `pip install` needed; optionally run `pip install -r requirements-optional.txt` for faster image resizing via Pillow).

**Windows:**
```bat
start-windows.bat
```
Or from a terminal:
```powershell
# Safe default: scoped to a specific folder
python pi_mcp.py --cwd C:\Projects

# Full-PC access (like an unrestricted agentic CLI):
python pi_mcp.py --unrestricted

# Safe inspection mode (read + screenshot only, no write/edit/bash):
python pi_mcp.py --read-only
```

**Linux / macOS:**
```bash
chmod +x start-unix.sh
./start-unix.sh --cwd ~/projects
```

On first run, Pi-MCP generates and prints your local OAuth credentials (saved in `~/.pi-mcp/config.json`):
- `Client ID`
- `Client Secret`
- `Admin Passphrase` (used on the browser consent popup when you connect Gemini/Claude/ChatGPT)

---

## 2. Get a Free Static HTTPS Address

Web AI clients (like Gemini's **Connect to an MCP server** modal) require a public `https://` URL. Choose either free static option:

### Option A: Tailscale Funnel (Recommended — 100% Free, Permanent, No Interstitial)
[Tailscale Funnel](https://tailscale.com/kb/1223/funnel) gives your PC a permanent free HTTPS URL (`https://<your-pc>.<your-tailnet>.ts.net`) with automatic TLS and no browser warning page.

1. Install [Tailscale](https://tailscale.com/download) and sign in with a free personal account.
2. In the Tailscale Admin Console -> **DNS**, enable **MagicDNS** and **HTTPS Certificates**, and enable **Funnel** in Access Controls if prompted.
3. Run `tunnel-tailscale.bat` (or `tailscale funnel --bg 3847`).
4. Your permanent MCP URL is:
   ```
   https://<your-pc>.<your-tailnet>.ts.net/mcp
   ```

### Option B: ngrok Free Tier (1 Free Permanent Static Domain)
[ngrok](https://ngrok.com/) gives every free account **1 permanent static domain** (`https://<name>.ngrok-free.app`).

1. Sign up at ngrok, install the CLI, and run `ngrok config add-authtoken <TOKEN>`.
2. Claim your free static domain under **Cloud Edge -> Domains** in the ngrok dashboard.
3. Run `tunnel-ngrok.bat` (or `ngrok http --url=<your-domain>.ngrok-free.app 3847`).
4. Your permanent MCP URL is:
   ```
   https://<your-domain>.ngrok-free.app/mcp
   ```

*(Need a 10-second throwaway test without an account? Run `cloudflared tunnel --url http://localhost:3847` — gives a temporary `https://*.trycloudflare.com/mcp` URL.)*

---

## 3. Connect in Google Gemini (Web)

1. Open **Gemini** -> **Settings** -> **Connected Apps** -> **Add custom app** (**Connect to an MCP server**).
2. **MCP server URL**: Paste `https://<your-static-domain>/mcp`.
3. *(Optional)* Click **Additional settings -> Show more** and paste the `Client ID` and `Client Secret` printed by Pi-MCP (Pi-MCP also supports automatic Dynamic Client Registration if you leave them blank).
4. Click **Next** -> **Connect**. A browser popup opens to your local Pi-MCP consent screen.
5. Enter your **Admin Passphrase** from the Pi-MCP terminal and click **Approve & Connect**.
6. Your tokens are saved in `~/.pi-mcp/oauth_state.json`, so restarting Pi-MCP keeps your connection alive.

*(The same URL + OAuth flow also works in **Claude Web/Desktop -> Customize -> Connectors -> Add custom connector** and **ChatGPT -> Plugins/MCP -> Streamable HTTP**.)*

---

## Security & Auditing

- **Auditable by design**: ~600 lines of plain Python across 4 small files (`config.py`, `oauth.py`, `tools.py`, `server.py`) with zero obfuscated dependencies.
- **Real-time terminal log**: Every tool call and its arguments are printed live in your terminal (`[18:30:12] TOOL bash args=... -> OK`).
- **Workspace jail by default**: File paths outside `--cwd` are blocked unless you explicitly pass `--unrestricted`.
- **OAuth 2.1 + PKCE required by default**: Only clients you approve with your local Admin Passphrase can call tools. Never use `--auth none` on a public tunnel.

---

## Running the Built-in Test Suite

```bash
python -m unittest discover -s tests -v
```
