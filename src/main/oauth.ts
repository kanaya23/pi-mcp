import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Config } from "./config";

const ACCESS_TOKEN_TTL = 60 * 60 * 24 * 7; // 7 days in seconds
const REFRESH_TOKEN_TTL = 60 * 60 * 24 * 90; // 90 days in seconds
const AUTH_CODE_TTL = 300; // 5 minutes in seconds
const MAX_DYNAMIC_CLIENTS = 100;
const MAX_REDIRECT_URIS_PER_CLIENT = 20;
const MAX_REDIRECT_URI_LENGTH = 2048;

interface OAuthClientRecord {
  client_id: string;
  client_secret?: string;
  client_secret_expires_at?: number;
  client_name: string;
  redirect_uris: string[];
  grant_types?: string[];
  response_types?: string[];
  token_endpoint_auth_method?: string;
  client_id_issued_at?: number;
  static?: boolean;
}

interface AuthCodeRecord {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  scope: string;
  resource: string;
  expires_at: number;
}

interface AccessTokenRecord {
  client_id: string;
  scope: string;
  expires_at: number;
}

interface RefreshTokenRecord {
  client_id: string;
  scope: string;
  created_at: number;
  expires_at?: number;
}

function nowSec(): number {
  return Date.now() / 1000;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!verifier || !challenge) return false;
  const digest = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
  return safeEqual(digest, challenge);
}

export class OAuthStore {
  public readonly config: Config;
  public clients: Record<string, OAuthClientRecord> = {};
  public authCodes: Record<string, AuthCodeRecord> = {};
  public accessTokens: Record<string, AccessTokenRecord> = {};
  public refreshTokens: Record<string, RefreshTokenRecord> = {};

  constructor(config: Config) {
    this.config = config;
    this._load();
    this.clients[this.config.clientId] = {
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      client_name: "Static MCP Client",
      redirect_uris: [],
      static: true,
    };
  }

  private _load(): void {
    if (!fs.existsSync(this.config.statePath)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.config.statePath, "utf-8")) as {
        clients?: Record<string, OAuthClientRecord>;
        access_tokens?: Record<string, AccessTokenRecord>;
        refresh_tokens?: Record<string, RefreshTokenRecord>;
      };
      this.clients = data.clients ?? {};
      this.accessTokens = data.access_tokens ?? {};
      this.refreshTokens = data.refresh_tokens ?? {};
    } catch {
      // ignore corrupted state
    }
  }

  private _save(): void {
    const now = nowSec();
    const pruned: Record<string, AccessTokenRecord> = {};
    for (const [k, v] of Object.entries(this.accessTokens)) {
      if ((v.expires_at ?? 0) > now) {
        pruned[k] = v;
      }
    }
    this.accessTokens = pruned;
    const prunedRefresh: Record<string, RefreshTokenRecord> = {};
    for (const [k, v] of Object.entries(this.refreshTokens)) {
      const exp =
        v.expires_at ?? (v.created_at ? v.created_at + REFRESH_TOKEN_TTL : now + REFRESH_TOKEN_TTL);
      if (exp > now) {
        prunedRefresh[k] = v;
      }
    }
    this.refreshTokens = prunedRefresh;
    const payload = {
      clients: this.clients,
      access_tokens: this.accessTokens,
      refresh_tokens: this.refreshTokens,
    };
    fs.mkdirSync(path.dirname(this.config.statePath), { recursive: true });
    const tmp = `${this.config.statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmp, this.config.statePath);
  }

  public protectedResourceMetadata(origin: string): Record<string, unknown> {
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:tools", "offline_access"],
    };
  }

  public authorizationServerMetadata(origin: string): Record<string, unknown> {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
        "client_secret_basic",
      ],
      scopes_supported: ["mcp:tools", "offline_access"],
    };
  }

  public registerClient(body: Record<string, unknown>): OAuthClientRecord {
    const clientId = `dcr-${crypto.randomBytes(12).toString("hex")}`;
    const authMethod = String(body.token_endpoint_auth_method || "none");
    const clientSecret = authMethod !== "none" ? crypto.randomBytes(24).toString("base64url") : "";
    const rawUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    const redirectUris: string[] = [];
    for (const raw of rawUris) {
      if (redirectUris.length >= MAX_REDIRECT_URIS_PER_CLIENT) break;
      const uri = String(raw ?? "").trim();
      if (!uri || uri.length > MAX_REDIRECT_URI_LENGTH) continue;
      try {
        // Validate URL syntax while allowing registered custom native schemes
        new URL(uri);
        redirectUris.push(uri);
      } catch {
        // skip malformed redirect URI
      }
    }
    const record: OAuthClientRecord = {
      client_id: clientId,
      client_name: String(body.client_name || "MCP Client").slice(0, 120),
      redirect_uris: redirectUris,
      grant_types: Array.isArray(body.grant_types)
        ? body.grant_types.map(String)
        : ["authorization_code", "refresh_token"],
      response_types: Array.isArray(body.response_types) ? body.response_types.map(String) : ["code"],
      token_endpoint_auth_method: authMethod,
      client_id_issued_at: Math.floor(nowSec()),
    };
    if (clientSecret) {
      record.client_secret = clientSecret;
      record.client_secret_expires_at = 0;
    }
    // Evict oldest non-static dynamic clients if at capacity
    const dynamicEntries = Object.entries(this.clients).filter(([, c]) => !c.static);
    if (dynamicEntries.length >= MAX_DYNAMIC_CLIENTS) {
      dynamicEntries.sort((a, b) => (a[1].client_id_issued_at ?? 0) - (b[1].client_id_issued_at ?? 0));
      const toEvict = dynamicEntries.length - MAX_DYNAMIC_CLIENTS + 1;
      for (let i = 0; i < toEvict; i += 1) {
        delete this.clients[dynamicEntries[i][0]];
      }
    }
    this.clients[clientId] = record;
    this._save();
    return record;
  }

  public renderConsentPage(params: Record<string, string>, error = ""): string {
    const clientId = params.client_id ?? "";
    const client = this.clients[clientId];
    const clientName = client?.client_name || clientId || "Unknown Client";
    const redirectUri = params.redirect_uri ?? "";
    const scope = params.scope || "mcp:tools";
    const accessBadge = this.config.readOnly
      ? "READ-ONLY"
      : this.config.unrestricted
        ? `FULL PC (${this.config.rootDir})`
        : `JAILED (${this.config.rootDir})`;

    const allowHidden = new Set([
      "client_id",
      "redirect_uri",
      "response_type",
      "scope",
      "state",
      "code_challenge",
      "code_challenge_method",
      "resource",
    ]);
    const hiddenFields = Object.entries(params)
      .filter(([k]) => allowHidden.has(k))
      .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
      .join("\n");

    const errorHtml = error ? `<div class="err" role="alert">${escapeHtml(error)}</div>` : "";

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize Pi-MCP</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #F8F9FA;
      --surface-low: #FFFFFF;
      --surface: #EFF3F8;
      --outline-variant: #C4C7C5;
      --on-surface: #1F1F1F;
      --on-surface-variant: #444746;
      --primary: #0B57D0;
      --on-primary: #FFFFFF;
      --primary-container: #D3E3FD;
      --on-primary-container: #041E49;
      --err-bg: #F9DEDC;
      --err-fg: #410E0B;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111318;
        --surface-low: #191C22;
        --surface: #1E2128;
        --outline-variant: #44474F;
        --on-surface: #E3E2E6;
        --on-surface-variant: #C4C6D0;
        --primary: #A8C7FA;
        --on-primary: #062E6F;
        --primary-container: #0842A0;
        --on-primary-container: #D3E3FD;
        --err-bg: #8C1D18;
        --err-fg: #F9DEDC;
      }
    }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center;
      background: var(--bg); color: var(--on-surface);
      font-family: "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
    }
    .card {
      width: min(440px, 92vw); background: var(--surface-low);
      border: 1px solid var(--outline-variant); border-radius: 28px; padding: 28px;
    }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 600; }
    .sub { color: var(--on-surface-variant); font-size: 13px; margin: 0 0 18px; }
    .meta {
      background: var(--surface); border-radius: 16px;
      padding: 14px 16px; font-size: 13px; margin-bottom: 18px;
    }
    .meta div { margin: 6px 0; word-break: break-all; }
    .label { color: var(--on-surface-variant); }
    .badge {
      display: inline-block; padding: 2px 10px; border-radius: 9999px;
      background: var(--primary-container); color: var(--on-primary-container);
      font-size: 11px; font-weight: 600;
    }
    label { display: block; font-size: 13px; color: var(--on-surface-variant); margin-bottom: 6px; }
    input[type="password"] {
      width: 100%; box-sizing: border-box; padding: 12px 14px; border-radius: 12px;
      border: 1px solid var(--outline-variant); background: var(--bg);
      color: var(--on-surface); font-size: 14px; margin-bottom: 18px;
    }
    .actions { display: flex; gap: 10px; justify-content: flex-end; }
    button {
      padding: 10px 20px; border-radius: 9999px; border: 1px solid transparent;
      font-weight: 600; cursor: pointer; font-size: 14px;
    }
    .approve { background: var(--primary); color: var(--on-primary); }
    .deny { background: transparent; border-color: var(--outline-variant); color: var(--on-surface); }
    .err {
      background: var(--err-bg); color: var(--err-fg);
      padding: 10px 14px; border-radius: 12px; font-size: 13px; margin-bottom: 14px;
    }
  </style>
</head>
<body>
  <form class="card" method="POST" action="/oauth/authorize">
    <h1>Authorize Pi-MCP Access</h1>
    <p class="sub">An external AI client is requesting local tool access on this PC.</p>
    <div class="meta">
      <div><span class="label">Client:</span> <strong>${escapeHtml(clientName)}</strong></div>
      <div><span class="label">Redirect:</span> ${escapeHtml(redirectUri)}</div>
      <div><span class="label">Scope:</span> ${escapeHtml(scope)}</div>
      <div><span class="label">Security:</span> <span class="badge">${escapeHtml(this.config.securityMode)}</span></div>
      <div><span class="label">Workspace:</span> ${escapeHtml(accessBadge)}</div>
    </div>
    ${errorHtml}
    ${hiddenFields}
    <label for="pw">Admin Passphrase (from Pi-MCP Settings)</label>
    <input id="pw" name="password" type="password" autocomplete="off" required autofocus />
    <div class="actions">
      <button class="deny" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
      <button class="approve" type="submit" name="decision" value="approve">Approve</button>
    </div>
  </form>
</body>
</html>`;
  }

  public validateAuthorizeRequest(
    clientId: string,
    redirectUri: string,
    opts?: { codeChallenge?: string; codeChallengeMethod?: string; requirePkce?: boolean },
  ): { ok: boolean; error?: string } {
    const cid = (clientId ?? "").trim();
    const client = cid ? this.clients[cid] : undefined;
    if (!client) {
      return { ok: false, error: "Unknown or unregistered client_id." };
    }
    const rawUri = (redirectUri ?? "").trim();
    if (!rawUri || rawUri.length > MAX_REDIRECT_URI_LENGTH) {
      return { ok: false, error: "Invalid or missing redirect_uri." };
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUri);
    } catch {
      return { ok: false, error: "Malformed redirect_uri." };
    }
    const isStandardScheme = parsed.protocol === "http:" || parsed.protocol === "https:";
    const matchesRegistered = client.redirect_uris.includes(rawUri);
    if (client.redirect_uris.length > 0 && !matchesRegistered) {
      return { ok: false, error: "redirect_uri does not match registered client redirect_uris." };
    }
    if (!isStandardScheme && !matchesRegistered) {
      return { ok: false, error: `Unsupported redirect_uri scheme: ${parsed.protocol}` };
    }
    if (opts) {
      const method = (opts.codeChallengeMethod ?? "").trim();
      if (method && method !== "S256") {
        return { ok: false, error: "Unsupported code_challenge_method; only S256 is supported." };
      }
      const requirePkce = opts.requirePkce ?? !client.static;
      const challenge = (opts.codeChallenge ?? "").trim();
      if (requirePkce && !challenge) {
        return { ok: false, error: "Missing required PKCE code_challenge." };
      }
    }
    return { ok: true };
  }

  public issueAuthCode(params: Record<string, string>): string {
    const method = (params.code_challenge_method ?? "").trim();
    if (method && method !== "S256") {
      throw new Error("Unsupported code_challenge_method; only S256 is supported.");
    }
    const code = crypto.randomBytes(32).toString("base64url");
    this.authCodes[code] = {
      client_id: params.client_id ?? "",
      redirect_uri: params.redirect_uri ?? "",
      code_challenge: params.code_challenge ?? "",
      code_challenge_method: method,
      scope: params.scope || "mcp:tools",
      resource: params.resource ?? "",
      expires_at: nowSec() + AUTH_CODE_TTL,
    };
    return code;
  }

  public buildRedirectUrl(redirectUri: string, extraParams: Record<string, string>): string {
    const rawUri = (redirectUri ?? "").trim();
    if (!rawUri) {
      throw new Error("Invalid redirect_uri: empty URL.");
    }
    let url: URL;
    try {
      url = new URL(rawUri);
    } catch {
      throw new Error(`Invalid redirect_uri: ${rawUri}`);
    }
    for (const [k, v] of Object.entries(extraParams)) {
      if (v) {
        url.searchParams.append(k, v);
      }
    }
    return url.toString();
  }

  public exchangeToken(
    form: Record<string, string>,
    basicAuth: [string, string] | null = null,
  ): [number, Record<string, unknown>] {
    const grantType = form.grant_type ?? "";
    const clientId = form.client_id || (basicAuth ? basicAuth[0] : "");
    const clientSecret = form.client_secret || (basicAuth ? basicAuth[1] : "");

    const verifyBoundClient = (boundClientId: string): [number, Record<string, unknown>] | null => {
      const boundClient = boundClientId ? this.clients[boundClientId] : undefined;
      if (boundClient && boundClient.client_secret) {
        if (!safeEqual(clientSecret, boundClient.client_secret)) {
          return [401, { error: "invalid_client", error_description: "Invalid client secret." }];
        }
      }
      return null;
    };

    if (grantType === "authorization_code") {
      const code = form.code ?? "";
      const record = this.authCodes[code];
      delete this.authCodes[code];
      if (!record || record.expires_at < nowSec()) {
        return [
          400,
          { error: "invalid_grant", error_description: "Authorization code expired or invalid." },
        ];
      }
      if (record.client_id && record.client_id !== clientId) {
        return [400, { error: "invalid_grant", error_description: "Client ID mismatch." }];
      }
      const boundClientId = record.client_id || clientId;
      const authErr = verifyBoundClient(boundClientId);
      if (authErr) return authErr;

      const redirectUri = form.redirect_uri ?? "";
      if (record.redirect_uri && record.redirect_uri !== redirectUri) {
        return [400, { error: "invalid_grant", error_description: "Redirect URI mismatch." }];
      }
      if (record.code_challenge_method && record.code_challenge_method !== "S256") {
        return [400, { error: "invalid_grant", error_description: "Unsupported code_challenge_method." }];
      }
      if (record.code_challenge) {
        const verifier = form.code_verifier ?? "";
        if (!verifyPkceS256(verifier, record.code_challenge)) {
          return [400, { error: "invalid_grant", error_description: "PKCE verification failed." }];
        }
      }
      return [200, this._mintTokens(boundClientId, record.scope)];
    }

    if (grantType === "refresh_token") {
      const rt = form.refresh_token ?? "";
      const record = this.refreshTokens[rt];
      if (!record) {
        return [400, { error: "invalid_grant", error_description: "Invalid refresh token." }];
      }
      const exp =
        record.expires_at ?? (record.created_at ? record.created_at + REFRESH_TOKEN_TTL : Infinity);
      if (exp <= nowSec()) {
        delete this.refreshTokens[rt];
        this._save();
        return [400, { error: "invalid_grant", error_description: "Refresh token expired." }];
      }
      if (record.client_id && record.client_id !== clientId) {
        return [400, { error: "invalid_grant", error_description: "Client ID mismatch." }];
      }
      const boundClientId = record.client_id || clientId;
      const authErr = verifyBoundClient(boundClientId);
      if (authErr) return authErr;

      return [200, this._mintTokens(boundClientId, record.scope || "mcp:tools", rt)];
    }

    const client = this.clients[clientId];
    if (client && client.client_secret) {
      if (!safeEqual(clientSecret, client.client_secret)) {
        return [401, { error: "invalid_client", error_description: "Invalid client secret." }];
      }
    }

    return [
      400,
      { error: "unsupported_grant_type", error_description: `Unsupported grant_type: ${grantType}` },
    ];
  }

  private _mintTokens(
    clientId: string,
    scope: string,
    existingRefresh?: string,
  ): Record<string, unknown> {
    const accessToken = `pimcp_${crypto.randomBytes(32).toString("base64url")}`;
    const refreshToken = existingRefresh || `pimcp_rt_${crypto.randomBytes(32).toString("base64url")}`;
    const now = nowSec();
    this.accessTokens[accessToken] = {
      client_id: clientId,
      scope,
      expires_at: now + ACCESS_TOKEN_TTL,
    };
    this.refreshTokens[refreshToken] = {
      client_id: clientId,
      scope,
      created_at: now,
      expires_at: now + REFRESH_TOKEN_TTL,
    };
    this._save();
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL,
      refresh_token: refreshToken,
      scope,
    };
  }

  public validateBearer(authHeader: string): boolean {
    if (this.config.authMode === "none") return true;
    if (!authHeader.startsWith("Bearer ")) return false;
    const token = authHeader.slice(7).trim();
    if (!token) return false;
    if (this.config.authMode === "bearer") {
      return safeEqual(token, this.config.bearerToken);
    }
    if (safeEqual(token, this.config.bearerToken)) {
      return true;
    }
    const record = this.accessTokens[token];
    if (!record) return false;
    if ((record.expires_at ?? 0) < nowSec()) {
      delete this.accessTokens[token];
      return false;
    }
    return true;
  }

  public verifyAdminPassword(password: string): boolean {
    return safeEqual(password, this.config.adminPassword);
  }
}
