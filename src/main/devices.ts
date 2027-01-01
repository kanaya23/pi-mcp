import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { DevicePeer, DeviceRole, PairingPayload } from "../shared/types";
import type { TailscalePeerInfo } from "./tailscale";

let cachedPkgVersion: string | null = null;

export function getPackageVersion(): string {
  if (cachedPkgVersion) return cachedPkgVersion;
  const candidates = [
    path.resolve(__dirname, "..", "..", "package.json"),
    path.resolve(__dirname, "..", "..", "..", "package.json"),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, "utf-8")) as { version?: string };
        if (typeof parsed.version === "string" && parsed.version.trim()) {
          cachedPkgVersion = parsed.version.trim();
          return cachedPkgVersion;
        }
      }
    } catch {
      // try next
    }
  }
  cachedPkgVersion = "2.6.2-experimental";
  return cachedPkgVersion;
}

export interface HealthProbeInfo {
  ok: boolean;
  version?: string;
  hostname?: string;
  os?: string;
  deviceId?: string;
  role?: DeviceRole;
}

export function detectLocalLanIpv4(): string {
  const ifaces = os.networkInterfaces();
  const candidates: string[] = [];
  const fallbackCandidates: string[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    const isVirtual = /tailscale|tun|tap|docker|veth|br-|wsl|hyper-v|virtualbox|vmware/i.test(name);
    for (const addr of list) {
      if (addr.internal || addr.family !== "IPv4") continue;
      if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr.address)) continue;
      if (/^169\.254\./.test(addr.address)) continue;
      if (isVirtual) {
        fallbackCandidates.push(addr.address);
      } else {
        candidates.push(addr.address);
      }
    }
  }
  const pool = candidates.length > 0 ? candidates : fallbackCandidates;
  const preferred =
    pool.find((ip) => ip.startsWith("192.168.")) ||
    pool.find((ip) => ip.startsWith("10.")) ||
    pool.find((ip) => /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) ||
    pool[0] ||
    "";
  return preferred;
}

export function probeDeviceHealth(baseUrl: string, timeoutMs = 1_500): Promise<HealthProbeInfo> {
  return new Promise((resolve) => {
    let urlObj: URL;
    try {
      urlObj = new URL("/health", baseUrl);
    } catch {
      resolve({ ok: false });
      return;
    }
    const client = urlObj.protocol === "https:" ? https : http;
    const req = client.get(
      urlObj,
      {
        timeout: timeoutMs,
        headers: {
          Accept: "application/json",
          "User-Agent": `Pi-MCP-Controller/${getPackageVersion()}`,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => {
          if (body.length < 8192) body += chunk.toString("utf-8");
        });
        res.on("end", () => {
          if ((res.statusCode ?? 0) !== 200) {
            resolve({ ok: false });
            return;
          }
          try {
            const obj = JSON.parse(body) as Record<string, unknown>;
            if (obj.name !== "pi-mcp" || obj.status !== "ok") {
              resolve({ ok: false });
              return;
            }
            const role = obj.role === "controller" || obj.role === "node" ? obj.role : undefined;
            resolve({
              ok: true,
              version: typeof obj.version === "string" ? obj.version : undefined,
              hostname: typeof obj.hostname === "string" ? obj.hostname : undefined,
              os: typeof obj.os === "string" ? obj.os : undefined,
              deviceId: typeof obj.device_id === "string" ? obj.device_id : undefined,
              role,
            });
          } catch {
            resolve({ ok: false });
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false });
    });
    req.on("error", () => resolve({ ok: false }));
  });
}

export const MAX_RPC_RESPONSE_BYTES = 32 * 1024 * 1024;

export function proxyMcpRpc(
  baseUrl: string,
  rpcPayload: Record<string, unknown>,
  opts: { bearerToken?: string; timeoutMs?: number; sessionId?: string; maxResponseBytes?: number } = {},
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    let urlObj: URL;
    try {
      const clean = baseUrl.replace(/\/+$/, "");
      urlObj = new URL(clean.endsWith("/mcp") ? clean : `${clean}/mcp`);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(`Invalid target URL: ${baseUrl}`));
      return;
    }

    const raw = Buffer.from(JSON.stringify(rpcPayload), "utf-8");
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Content-Length": String(raw.length),
      Accept: "application/json",
      "X-Pi-MCP-Hop": "1",
    };
    if (opts.bearerToken) {
      headers.Authorization = `Bearer ${opts.bearerToken}`;
    }
    if (opts.sessionId) {
      headers["Mcp-Session-Id"] = opts.sessionId;
    }

    const client = urlObj.protocol === "https:" ? https : http;
    const req = client.request(
      urlObj,
      {
        method: "POST",
        timeout: opts.timeoutMs ?? 120_000,
        headers,
      },
      (res) => {
        const maxBytes = opts.maxResponseBytes ?? MAX_RPC_RESPONSE_BYTES;
        let totalBytes = 0;
        let aborted = false;
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => {
          if (aborted) return;
          totalBytes += c.length;
          if (totalBytes > maxBytes) {
            aborted = true;
            const err = new Error(`Remote device response exceeded maximum allowed size (${maxBytes} bytes).`);
            res.destroy();
            req.destroy();
            reject(err);
            return;
          }
          chunks.push(c);
        });
        res.on("error", (err) => {
          if (aborted) return;
          aborted = true;
          reject(err);
        });
        res.on("end", () => {
          if (aborted) return;
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString("utf-8").trim();
          if (!text) {
            resolve({ status, body: null });
            return;
          }
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            resolve({ status, body: parsed });
          } catch {
            reject(new Error(`Remote device returned non-JSON response (HTTP ${status}): ${text.slice(0, 200)}`));
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Remote device request timed out (${urlObj.host}).`));
    });
    req.on("error", reject);
    req.write(raw);
    req.end();
  });
}

interface StoredDeviceRecord {
  peer: DevicePeer;
  bearerToken?: string;
}

export class DeviceRegistry {
  private readonly devices = new Map<string, StoredDeviceRecord>();
  private readonly establishedDevices = new Set<string>();

  public isSessionEstablished(deviceId: string): boolean {
    return this.establishedDevices.has(deviceId);
  }

  public markSessionEstablished(deviceId: string, established: boolean): void {
    if (established) {
      this.establishedDevices.add(deviceId);
    } else {
      this.establishedDevices.delete(deviceId);
    }
  }

  public clearAllEstablished(): void {
    this.establishedDevices.clear();
  }

  public listPeers(): DevicePeer[] {
    return Array.from(this.devices.values())
      .map((r) => ({ ...r.peer }))
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        if (a.piMcpDetected !== b.piMcpDetected) return a.piMcpDetected ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }

  public getRecord(deviceId: string): StoredDeviceRecord | null {
    return this.devices.get(deviceId) ?? null;
  }

  public upsertClaimedDevice(payload: PairingPayload, health?: HealthProbeInfo): DevicePeer {
    const id =
      payload.deviceId ||
      health?.deviceId ||
      `qr-${Buffer.from(payload.url).toString("base64url").slice(0, 16)}`;
    const existing = this.devices.get(id);
    const isReachable = health ? health.ok : true;
    const peer: DevicePeer = {
      id,
      name: payload.name || health?.hostname || existing?.peer.name || payload.url,
      url: payload.url.replace(/\/+$/, ""),
      os: health?.os || payload.os || existing?.peer.os || "unknown",
      transport: payload.transport,
      online: isReachable,
      piMcpDetected: isReachable,
      piMcpVersion: health?.version ?? (isReachable ? existing?.peer.piMcpVersion : undefined),
      role: health?.role ?? existing?.peer.role ?? "node",
      trusted: true,
      ephemeral: payload.transport !== "tailscale" && Boolean(payload.expiresAt && payload.expiresAt > 0),
      lastSeen: isReachable ? Date.now() : existing?.peer.lastSeen,
    };
    this.devices.set(id, { peer, bearerToken: payload.token });
    return { ...peer };
  }

  public loadSavedDevices(saved: Array<{ id: string; name: string; url: string; os: string; transport: DevicePeer["transport"]; bearerToken: string }>): void {
    for (const d of saved) {
      if (this.devices.has(d.id)) continue;
      this.devices.set(d.id, {
        peer: {
          id: d.id,
          name: d.name,
          url: d.url,
          os: d.os,
          transport: d.transport,
          online: false,
          piMcpDetected: false,
          role: "node",
          trusted: true,
          ephemeral: false,
        },
        bearerToken: d.bearerToken,
      });
    }
  }

  public removeDevice(deviceId: string): boolean {
    this.establishedDevices.delete(deviceId);
    return this.devices.delete(deviceId);
  }

  public mergeTailscalePeers(
    tsPeers: TailscalePeerInfo[],
    probes: Map<string, HealthProbeInfo>,
    selfLogin: string,
    defaultPort = 3847,
  ): void {
    const activeTsIds = new Set<string>();
    for (const tp of tsPeers) {
      activeTsIds.add(tp.id);
      const url = `http://${tp.ipv4}:${defaultPort}`;
      const probe = probes.get(tp.id);
      const sameAccount = Boolean(selfLogin && tp.loginName && tp.loginName.toLowerCase() === selfLogin.toLowerCase());
      const existing = this.devices.get(tp.id);
      const peer: DevicePeer = {
        id: tp.id,
        name: probe?.hostname || tp.hostName,
        dnsName: tp.dnsName,
        url,
        ip: tp.ipv4,
        os: probe?.os || tp.os,
        transport: "tailscale",
        online: tp.online,
        piMcpDetected: Boolean(probe?.ok),
        piMcpVersion: probe?.version,
        role: probe?.role,
        trusted: sameAccount,
        ephemeral: false,
        lastSeen: tp.online ? Date.now() : existing?.peer.lastSeen,
      };
      this.devices.set(tp.id, { peer, bearerToken: existing?.bearerToken });
    }
    for (const [id, rec] of Array.from(this.devices.entries())) {
      if (rec.peer.transport === "tailscale" && !rec.peer.ephemeral && !activeTsIds.has(id)) {
        this.devices.delete(id);
        this.establishedDevices.delete(id);
      }
    }
  }
}

export function renderPairPageHtml(unlocked: boolean, controllerName: string, errorMessage = ""): string {
  const safeName = controllerName.replace(/[<>&"]/g, "");
  const safeErr = errorMessage.replace(/[<>&"]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Pi-MCP Pair</title>
  <style>
    :root { color-scheme: dark light; }
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 20px; font-family: system-ui, -apple-system, sans-serif;
      background: #111318; color: #e3e2e6; min-height: 100svh;
      display: flex; align-items: center; justify-content: center;
    }
    .card {
      width: 100%; max-width: 420px; background: #191c22; border: 1px solid #2e323c;
      border-radius: 20px; padding: 20px;
    }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 600; }
    p { margin: 0 0 16px; color: #b8bcc8; font-size: 14px; line-height: 1.45; }
    button {
      width: 100%; border: 0; border-radius: 999px; padding: 12px 16px;
      font-size: 15px; font-weight: 600; cursor: pointer;
      background: #a8c7fa; color: #062e6f; margin-top: 8px;
    }
    button.secondary { background: #282c34; color: #e3e2e6; }
    input, textarea {
      width: 100%; background: #111318; color: #e3e2e6; border: 1px solid #44474f;
      border-radius: 12px; padding: 11px 12px; font-size: 14px; margin-top: 8px;
    }
    video {
      width: 100%; border-radius: 14px; background: #000; display: none;
      margin-top: 12px; aspect-ratio: 1 / 1; object-fit: cover;
    }
    .status {
      margin-top: 12px; font-size: 13px; padding: 10px 12px; border-radius: 12px;
      background: #1e2128; color: #c4c6d0; display: none; word-break: break-word;
    }
    .status.ok { background: #0f3a24; color: #b6f2cd; display: block; }
    .status.err { background: #4e1c19; color: #f9dedc; display: block; }
    .status.info { display: block; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Pair Device to ${safeName || "Pi-MCP"}</h1>
    <p>Bookmark this page once. Scan a laptop's Share QR code to add it to your PC's Devices tab.</p>

    ${
      unlocked
        ? `
      <button id="scan-btn" type="button">Scan Laptop QR</button>
      <video id="cam" playsinline muted></video>
      <textarea id="paste-input" rows="2" placeholder="Or paste pi-mcp://pair#v1... code"></textarea>
      <button id="claim-btn" class="secondary" type="button">Add Pasted Code</button>
      <div id="status" class="status"></div>
      <script>
        const scanBtn = document.getElementById('scan-btn');
        const cam = document.getElementById('cam');
        const pasteInput = document.getElementById('paste-input');
        const claimBtn = document.getElementById('claim-btn');
        const statusEl = document.getElementById('status');
        let stream = null;
        let scanning = false;

        function setStatus(kind, msg) {
          statusEl.className = 'status ' + kind;
          statusEl.textContent = msg;
        }

        function stopCam() {
          scanning = false;
          if (stream) {
            stream.getTracks().forEach(t => t.stop());
            stream = null;
          }
          cam.style.display = 'none';
          scanBtn.textContent = 'Scan Laptop QR';
        }

        async function claim(code) {
          setStatus('info', 'Connecting laptop...');
          try {
            const res = await fetch('/pair/claim', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ code: String(code || '').trim() }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
            setStatus('ok', 'Added ' + data.device.name + ' (' + data.device.transport + '). Check your PC Devices tab.');
            pasteInput.value = '';
          } catch (err) {
            setStatus('err', err.message || String(err));
          }
        }

        claimBtn.addEventListener('click', () => {
          if (!pasteInput.value.trim()) return setStatus('err', 'Paste a pairing code first.');
          claim(pasteInput.value.trim());
        });

        scanBtn.addEventListener('click', async () => {
          if (scanning) { stopCam(); return; }
          if (!('BarcodeDetector' in window)) {
            setStatus('err', 'Camera QR scanner is not supported in this browser. Use the paste box below or open in Chrome/Edge.');
            return;
          }
          try {
            const detector = new BarcodeDetector({ formats: ['qr_code'] });
            stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
            cam.srcObject = stream;
            await cam.play();
            cam.style.display = 'block';
            scanning = true;
            scanBtn.textContent = 'Stop Camera';
            setStatus('info', 'Point your camera at the laptop QR code...');
            const tick = async () => {
              if (!scanning) return;
              try {
                const found = await detector.detect(cam);
                if (found.length > 0 && found[0].rawValue) {
                  stopCam();
                  await claim(found[0].rawValue);
                  return;
                }
              } catch {}
              requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          } catch (err) {
            stopCam();
            setStatus('err', 'Camera access failed: ' + (err.message || err));
          }
        });
      </script>
      `
        : `
      <form method="POST" action="/pair/unlock">
        <input name="password" type="password" autocomplete="current-password" placeholder="Controller admin passphrase" required />
        <button type="submit">Unlock Scanner</button>
      </form>
      ${safeErr ? `<div class="status err">${safeErr}</div>` : `<div class="status info">Passphrase is stored in an HttpOnly cookie on this phone so you only unlock once.</div>`}
      `
    }
  </main>
</body>
</html>`;
}
