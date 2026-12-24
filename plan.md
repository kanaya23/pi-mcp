# Unified Device Access Plan (Controller / Node)

Architecture and micro-task implementation plan for adding single-link, multi-device control to **Pi-MCP Mediator (v2.4.0)** across Windows and Linux.

## 1. Core Goal

Keep **one single public MCP URL** connected to Gemini / Claude / ChatGPT (hosted by your primary PC), while allowing you to select and control any other laptop running `pi-mcp` from a new **Devices** tab.

No second MCP connection is needed in the AI client. Tool calls (`establish`, `read`, `write`, `edit`, `find`, `grep`, `bash`, `task`, `parallel`, `screenshot`, `skill`) and prompts (`prompts/list`, `prompts/get`) are transparently proxied by the Controller to the currently selected Node.

## 2. Asymmetric One-Way Model (Controller / Node)

Instead of a symmetric peer-to-peer mesh, use a strictly one-way **Controller -> Node** hierarchy inside **one portable binary** (no duplicate release builds):

| Setting | Controller (Primary PC) | Node (Laptops / Managed) |
| --- | --- | --- |
| **Devices tab** | Visible (discovers, pairs, switches target) | Hidden |
| **Inbound remote listener** | **Off** (cannot be controlled upstream) | **On** (when enabled / sharing) |
| **Standalone MCP use** | Yes (primary public tunnel URL) | Yes (can still connect its own tunnel to any AI client) |
| **Role config** | `role: "controller"` | `role: "node"` (safe default on fresh installs) |

Key properties:
- **Zero upstream blast radius**: Nodes never get a control path back to the Controller, and Node A cannot control Node B.
- **Standalone freedom**: Every Node remains a full `pi-mcp` instance capable of running its own Funnel / ngrok / Cloudflare / SSH endpoint independently.
- **Headless Linux parity**: Expose `--role controller|node`, `--tailnet`, and `--share lan|cloudflare` flags in `src/main/cli.ts`.

## 3. Three Plug-and-Play Connection Tiers

| Scenario | Transport | Trust / Pairing | Best For |
| --- | --- | --- | --- |
| **Your own laptops** | Tailscale (`100.x.y.z:3847`) | Auto-trusted via `tailscale whois` | Zero-click everyday switching |
| **Friend's laptop (same Wi-Fi)** | LAN IP (`192.168.x.x:3847`) | Ephemeral QR scanned from permanent phone bookmark | Instant local troubleshooting, zero downloads |
| **Friend's laptop (remote)** | Existing `cloudflared` / SSH tunnel | Ephemeral QR scanned from permanent phone bookmark | Remote support with no Tailscale install or account login |

### Tier 1: Tailscale Auto-Trust (Your Devices)
- Bind an optional secondary HTTP listener strictly to the Node's private Tailscale IPv4 (`100.x.y.z:3847`), never `0.0.0.0`. No root/admin rights are required on Windows or Linux.
- Discover peers using `tailscale status --json`, then probe `GET /health` with a short timeout (~1.5s) to list online peers running `pi-mcp`.
- Verify inbound tailnet requests using `tailscale whois --json <remoteIp>`:
  - If `caller.LoginName === self.LoginName`, auto-trust immediately with zero tokens or pairing steps.
  - If the caller is a different Tailscale account (shared tailnet), reject with `403` unless explicitly approved.
- Optional network-level hardening via Tailscale ACLs (`controller -> nodes:3847` only) so Nodes cannot even open a socket upstream to the Controller.

### Tier 2 & 3: Permanent Phone Bookmark + Scan-and-Receive (Client / Friend Laptops)
Zero copying or sending links from your PC to your phone:
1. **One-time bookmark on your phone**: Your Controller already has a **stable HTTPS URL** (Tailscale Funnel `https://<pc>.<tailnet>.ts.net` or static ngrok domain). Open `https://<pc-static-url>/pair` on your phone **once** and bookmark it / Add to Home Screen.
2. **Because it is HTTPS**, mobile browsers (iOS Safari / Android Chrome) allow live in-page camera access (`getUserMedia` + `BarcodeDetector` with a tiny fallback decoder).
3. **Friend runs portable `Pi-MCP.exe`** (or Linux AppImage), clicks **Share via LAN** or **Share via Cloudflared**. The Node generates a **one-time ephemeral Bearer token strictly in memory** (never saved to disk) and displays an offline SVG QR code containing a PC-URL-agnostic payload:
   ```text
   pi-mcp://pair#v1.<base64url({url, token, name, os, transport})>
   ```
   The friend's laptop never needs to know your PC's URL.
4. **Scan and receive**: Open your permanent phone bookmark, tap **Scan Laptop**, point at the QR code. The page decodes it in-memory and calls `POST /pair/claim` directly on your Controller (authenticated with your saved session cookie / passphrase).
5. The laptop immediately appears in your PC's **Devices** tab and you can start prompting.
6. **Leave no trace**: When support is done, close and delete `Pi-MCP.exe`. Because the share token lives only in memory, nothing stays behind and old QR screenshots immediately become dead.

*(Fallback: `/pair` also includes a compact paste box in case a phone browser lacks camera permissions or you are scanning from another device.)*

## 4. Security & Protocol Edge Cases

- **Loop guard**: Attach `X-Pi-MCP-Hop: 1` on proxied JSON-RPC requests; refuse to proxy any request that already carries it.
- **Per-device session state**: Track `sessionEstablished` per target device ID so switching between PC and Laptop does not force redundant `establish()` calls.
- **Remote approval prompts**: Recommend/default `turbo-guarded` on Nodes for unattended troubleshooting; later enhancement can stream approval prompts back to the Controller UI.
- **Independent enforcement**: Each Node's own `SecurityMode` and workspace jail remain authoritative on that machine.
- **Enriched `GET /health`**: Include non-sensitive metadata (`hostname`, `os`, `device_id`, `role`, `version`) so discovery identifies Nodes before authenticating.
- **Share token lifecycle**: Ephemeral share tokens expire when sharing stops, when the app closes, or after a configurable TTL (e.g., 4 hours).

## 5. Micro Implementation Tasks & Testing

Each micro-task is scoped to be small, independently testable, and committed cleanly.

### Phase 1: Role Model, Tailscale Identity & Discovery
- **M1.1 - Shared Types (`src/shared/types.ts`)**
  - Add `DeviceRole` (`"controller" | "node"`), `DeviceTransport` (`"tailscale" | "lan" | "cloudflare" | "ssh"`), `DevicePeer`, `ShareSessionState`, and `PairingPayload`.
  - Extend `MediatorState` and `PiMcpApi` with role, discovery, device selection, and share session fields/methods.
  - **Test**: `npm run build` compiles cleanly with zero TypeScript errors.
- **M1.2 - Tailscale Helpers (`src/main/tailscale.ts`)**
  - Add `parseTailscaleStatusPeers(json)`, `parseTailscaleWhois(json)`, `getSelfTailscaleIp()`, `getSelfLoginName()`, `getTailscalePeers()`, and `whoisIp(ip)` reusing `runTs`.
  - **Test**: Unit tests in `tests/pi_mcp.test.ts` with fixture JSON covering online/offline peers, IPv4 selection (`100.x.y.z`), trailing dot DNS trimming, and `whois` match vs. mismatch.
- **M1.3 - Role & Device Config (`src/main/config.ts`)**
  - Persist `role` (default `"node"`), `tailnetAccessEnabled` (default `false`), `trustedControllerLogins`, and `activeDeviceId` (default `"local"`).
  - Keep ephemeral share tokens strictly in memory (never written to `config.json` or `mediator_prefs.json`).
  - **Test**: Unit test verifying config defaults, persistence round-trip, and that ephemeral share tokens never hit disk.
- **M1.4 - Enriched `/health` (`src/main/server.ts`)**
  - Add `hostname`, `os`, `device_id`, and `role` to `GET /health` response.
  - **Test**: HTTP test against a local `PiMCPServer` instance asserting all fields exist and no secrets leak.

### Phase 2: One-Way Remote Listeners & Proxy Routing
- **M2.1 - Secondary Remote Listener (`src/main/server.ts`)**
  - Keep loopback `127.0.0.1:3847` for local/tunnel traffic.
  - Add start/stop helpers for a secondary HTTP listener bound strictly to either `100.x.y.z` (Tailscale mode) or the detected LAN IPv4 (ephemeral Share mode).
  - Enforce `role === "node"` before enabling inbound listeners (Controller refuses to bind an inbound remote listener).
  - **Test**: Unit test asserting Controller blocks inbound listener start, and Node accepts/stops secondary listener cleanly on `127.0.0.1` test bind.
- **M2.2 - Tailnet `whois` Gate & Ephemeral Token Gate (`src/main/server.ts`)**
  - On the Tailscale listener, validate caller via injectable `whoisFn(remoteIp)` checking `caller.LoginName === self.LoginName` or `trustedControllerLogins`.
  - On the Share listener/endpoint, validate `Authorization: Bearer <ephemeralToken>` with constant-time comparison and TTL check.
  - **Test**: Unit tests covering allowed same-account `whois`, rejected foreign-account `whois` (`403`), valid ephemeral token (`200`), expired/revoked token (`401`).
- **M2.3 - Outbound JSON-RPC Proxy + Loop Guard (`src/main/server.ts`)**
  - Add `DeviceRegistry` (in-memory + discovered Tailscale peers + claimed ephemeral nodes).
  - In `_dispatchRpc()`, when `activeDeviceId !== "local"`, forward `tools/list`, `tools/call`, `prompts/list`, and `prompts/get` to the selected Node's `/mcp` endpoint with `X-Pi-MCP-Hop: 1`.
  - Track `sessionEstablished` per device ID so switching back and forth preserves established sessions.
  - Reject any inbound request carrying `X-Pi-MCP-Hop: 1` when asked to proxy again.
  - **Test**: End-to-end local test spinning up two `PiMCPServer` instances (Controller + Node), verifying tool call proxying, per-device session persistence, and hop-loop rejection.

### Phase 3: Permanent Phone `/pair` Page & Ephemeral QR Sharing
- **M3.1 - Pairing Payload Codec & Zero-Dep SVG QR (`src/shared/pairing.ts`)**
  - Implement `encodePairingPayload(p)` / `decodePairingPayload(str)` using `pi-mcp://pair#v1.<base64url>` format with strict validation (only `http:`/`https:`, non-empty token).
  - Add a compact, zero-dependency QR matrix/SVG generator module (or minimal vendored encoder) so LAN QR works 100% offline.
  - **Test**: Unit tests for round-trip encode/decode, invalid/corrupt payload rejection, and SVG output validity.
- **M3.2 - Permanent `/pair` HTTPS Page & `/pair/claim` API (`src/main/server.ts`)**
  - Serve a clean, mobile-first HTML page at `GET /pair` (works as a permanent home-screen bookmark on your phone).
  - Include passphrase unlock (stores `HttpOnly; SameSite=Strict; Secure` session cookie so you only enter it once), live camera QR scanner (`getUserMedia` + `BarcodeDetector` / fallback), and a paste-code fallback.
  - Handle `POST /pair/claim` to validate auth cookie/Bearer, decode payload, probe `GET /health` on the target Node, and register it in `DeviceRegistry`.
  - **Test**: HTTP tests verifying unauthenticated `POST /pair/claim` returns `401`, authenticated claim registers the Node in `DeviceRegistry`, and bad payloads return `400`.
- **M3.3 - Node Share Session Manager (`src/main/index.ts` & `src/main/tunnel.ts`)**
  - Wire `startShareSession("lan" | "cloudflare")` to generate an in-memory ephemeral token, detect LAN IPv4 (or start a `cloudflared` tunnel via `TunnelManager`), and return `ShareSessionState` including the QR payload string and expiry.
  - Wire `stopShareSession()` to revoke the token immediately and tear down the listener/tunnel.
  - **Test**: Unit test verifying start/stop lifecycle clears the in-memory token immediately and prevents reuse.

### Phase 4: IPC Wiring, Devices Tab UI & Headless CLI
- **M4.1 - Electron IPC & Preload (`src/main/index.ts`, `src/main/preload.ts`)**
  - Expose `setRole`, `setTailnetAccess`, `discoverDevices`, `selectDevice`, `removeDevice`, `startShareSession`, `stopShareSession`.
  - Run peer discovery when the Devices tab opens and emit updated `MediatorState`.
  - **Test**: `npm run build` passes and Electron launches cleanly without IPC errors.
- **M4.2 - Role Switcher & Devices Tab UI (`src/renderer/index.html`, `src/renderer/app.ts`, `src/renderer/styles.css`)**
  - Add Role selector (`Controller` / `Node`) and Tailnet access toggle inside Settings.
  - Add **Devices** tab next to `Activity`, `Skills`, and `Instructions` (visible only when `role === "controller"`).
  - Render Material You cards for **This PC** + discovered Tailscale peers + QR-claimed support laptops with OS badge, transport pill, online dot, and **Use** / **Remove** buttons.
  - Keep `DESIGN.md` quiet readiness: header stays clean when targeting **This PC**; show a subtle tonal chip only when targeting a remote device.
  - **Test**: Visual & interactive check in Light/Dark themes across `This PC` -> remote Node -> back to `This PC`.
- **M4.3 - Node Share / QR Card UI (`src/renderer/index.html`, `src/renderer/app.ts`, `src/renderer/styles.css`)**
  - Add **Share for Support** panel/modal with **Share via LAN** and **Share via Cloudflared** buttons, offline SVG QR display, expiry countdown, copy payload button, and **Stop Sharing** button.
  - **Test**: Verify QR renders cleanly offline in LAN mode, Cloudflared mode shows tunnel status, and Stop Sharing clears the QR and revokes access.
- **M4.4 - Headless CLI Flags (`src/main/cli.ts`)**
  - Add `--role controller|node`, `--tailnet`, and `--share lan|cloudflare` options for Linux servers/laptops.
  - **Test**: `npm run start:headless -- --role node --tailnet --no-funnel` starts cleanly and responds to `/health`.
- **M4.5 - Full Suite & Release Check**
  - Run `npm test`, `npm run build`, and verify portable Windows/Linux packaging scripts still succeed.
