"""Lightweight OAuth 2.1 + PKCE + Dynamic Client Registration (DCR) for remote MCP clients.

Supports Gemini Connected Apps, Claude Web/Desktop, and ChatGPT Web/Desktop:
- /.well-known/oauth-protected-resource (RFC 9728)
- /.well-known/oauth-authorization-server (RFC 8414)
- /oauth/register (RFC 7591 Dynamic Client Registration)
- /oauth/authorize (Authorization Code + PKCE S256 with local passphrase approval)
- /oauth/token (authorization_code & refresh_token grants)
"""

from __future__ import annotations

import base64
import hashlib
import html
import json
import os
import secrets
import threading
import time
from typing import Any
from urllib.parse import urlencode, urlsplit, urlunsplit, parse_qsl

from .config import Config

ACCESS_TOKEN_TTL = 60 * 60 * 24 * 7  # 7 days
AUTH_CODE_TTL = 300  # 5 minutes


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def verify_pkce_s256(verifier: str, challenge: str) -> bool:
    if not verifier or not challenge:
        return False
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return secrets.compare_digest(_b64url(digest), challenge)


class OAuthStore:
    """Thread-safe, disk-backed OAuth 2.1 state store."""

    def __init__(self, config: Config) -> None:
        self.config = config
        self._lock = threading.Lock()
        self.clients: dict[str, dict[str, Any]] = {}
        self.auth_codes: dict[str, dict[str, Any]] = {}
        self.access_tokens: dict[str, dict[str, Any]] = {}
        self.refresh_tokens: dict[str, dict[str, Any]] = {}
        self._load()
        # Always ensure static configured client is registered
        self.clients[self.config.client_id] = {
            "client_id": self.config.client_id,
            "client_secret": self.config.client_secret,
            "client_name": "Static MCP Client",
            "redirect_uris": [],
            "static": True,
        }

    def _load(self) -> None:
        if not self.config.state_path.exists():
            return
        try:
            data = json.loads(self.config.state_path.read_text(encoding="utf-8"))
            self.clients = data.get("clients", {})
            self.access_tokens = data.get("access_tokens", {})
            self.refresh_tokens = data.get("refresh_tokens", {})
        except Exception:
            pass

    def _save(self) -> None:
        now = time.time()
        # Prune expired access tokens before saving
        self.access_tokens = {
            k: v for k, v in self.access_tokens.items() if v.get("expires_at", 0) > now
        }
        payload = {
            "clients": self.clients,
            "access_tokens": self.access_tokens,
            "refresh_tokens": self.refresh_tokens,
        }
        self.config.state_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        try:
            os.chmod(self.config.state_path, 0o600)
        except OSError:
            pass

    def protected_resource_metadata(self, origin: str) -> dict[str, Any]:
        return {
            "resource": f"{origin}/mcp",
            "authorization_servers": [origin],
            "bearer_methods_supported": ["header"],
            "scopes_supported": ["mcp:tools", "offline_access"],
        }

    def authorization_server_metadata(self, origin: str) -> dict[str, Any]:
        return {
            "issuer": origin,
            "authorization_endpoint": f"{origin}/oauth/authorize",
            "token_endpoint": f"{origin}/oauth/token",
            "registration_endpoint": f"{origin}/oauth/register",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": [
                "none",
                "client_secret_post",
                "client_secret_basic",
            ],
            "scopes_supported": ["mcp:tools", "offline_access"],
        }

    def register_client(self, body: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            client_id = f"dcr-{secrets.token_hex(12)}"
            auth_method = body.get("token_endpoint_auth_method", "none")
            client_secret = (
                secrets.token_urlsafe(24) if auth_method != "none" else ""
            )
            record = {
                "client_id": client_id,
                "client_name": str(body.get("client_name") or "MCP Client")[:120],
                "redirect_uris": list(body.get("redirect_uris") or []),
                "grant_types": list(
                    body.get("grant_types") or ["authorization_code", "refresh_token"]
                ),
                "response_types": list(body.get("response_types") or ["code"]),
                "token_endpoint_auth_method": auth_method,
                "client_id_issued_at": int(time.time()),
            }
            if client_secret:
                record["client_secret"] = client_secret
                record["client_secret_expires_at"] = 0
            self.clients[client_id] = record
            self._save()
            return record

    def render_consent_page(
        self,
        params: dict[str, str],
        error: str = "",
    ) -> str:
        client_id = params.get("client_id", "")
        client = self.clients.get(client_id, {})
        client_name = client.get("client_name") or client_id or "Unknown Client"
        redirect_uri = params.get("redirect_uri", "")
        scope = params.get("scope") or "mcp:tools"
        mode_badge = "READ-ONLY" if self.config.read_only else (
            "UNRESTRICTED PC" if self.config.unrestricted else f"ROOT: {self.config.root_dir}"
        )

        hidden_fields = "\n".join(
            f'<input type="hidden" name="{html.escape(k)}" value="{html.escape(v)}">'
            for k, v in params.items()
            if k in {
                "client_id",
                "redirect_uri",
                "response_type",
                "scope",
                "state",
                "code_challenge",
                "code_challenge_method",
                "resource",
            }
        )
        error_html = (
            f'<div class="err">{html.escape(error)}</div>' if error else ""
        )

        return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize Pi-MCP</title>
  <style>
    :root {{ color-scheme: dark; }}
    body {{
      margin: 0; min-height: 100vh; display: grid; place-items: center;
      background: #0d1117; color: #e6edf3;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
    }}
    .card {{
      width: min(440px, 92vw); background: #161b22; border: 1px solid #30363d;
      border-radius: 14px; padding: 26px; box-shadow: 0 20px 60px rgba(0,0,0,.45);
    }}
    h1 {{ margin: 0 0 6px; font-size: 20px; }}
    .sub {{ color: #8b949e; font-size: 13px; margin: 0 0 18px; }}
    .meta {{
      background: #0d1117; border: 1px solid #21262d; border-radius: 10px;
      padding: 12px 14px; font-size: 13px; margin-bottom: 18px;
    }}
    .meta div {{ margin: 5px 0; word-break: break-all; }}
    .label {{ color: #8b949e; }}
    .badge {{
      display: inline-block; padding: 2px 8px; border-radius: 999px;
      background: #1f6feb26; color: #58a6ff; font-size: 11px; font-weight: 600;
    }}
    input[type="password"] {{
      width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 8px;
      border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-size: 14px;
      margin: 6px 0 14px;
    }}
    .actions {{ display: flex; gap: 10px; }}
    button {{
      flex: 1; padding: 11px 14px; border-radius: 8px; border: 0; font-weight: 600;
      cursor: pointer; font-size: 14px;
    }}
    .approve {{ background: #238636; color: #fff; }}
    .approve:hover {{ background: #2ea043; }}
    .deny {{ background: #21262d; color: #c9d1d9; }}
    .err {{
      background: #f8514922; border: 1px solid #f85149; color: #ffa198;
      padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px;
    }}
  </style>
</head>
<body>
  <form class="card" method="POST" action="/oauth/authorize">
    <h1>Authorize Pi-MCP Access</h1>
    <p class="sub">An external AI client is requesting local tool access on your PC.</p>
    <div class="meta">
      <div><span class="label">Client:</span> <strong>{html.escape(client_name)}</strong></div>
      <div><span class="label">Redirect:</span> {html.escape(redirect_uri)}</div>
      <div><span class="label">Scope:</span> {html.escape(scope)}</div>
      <div><span class="label">Mode:</span> <span class="badge">{html.escape(mode_badge)}</span></div>
    </div>
    {error_html}
    {hidden_fields}
    <label for="pw" style="font-size:13px;color:#c9d1d9;">Local Admin Passphrase (shown in your Pi-MCP terminal)</label>
    <input id="pw" name="password" type="password" autocomplete="off" required autofocus />
    <div class="actions">
      <button class="deny" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
      <button class="approve" type="submit" name="decision" value="approve">Approve &amp; Connect</button>
    </div>
  </form>
</body>
</html>"""

    def issue_auth_code(self, params: dict[str, str]) -> str:
        code = secrets.token_urlsafe(32)
        with self._lock:
            self.auth_codes[code] = {
                "client_id": params.get("client_id", ""),
                "redirect_uri": params.get("redirect_uri", ""),
                "code_challenge": params.get("code_challenge", ""),
                "code_challenge_method": params.get("code_challenge_method", ""),
                "scope": params.get("scope", "mcp:tools"),
                "resource": params.get("resource", ""),
                "expires_at": time.time() + AUTH_CODE_TTL,
            }
        return code

    def build_redirect_url(self, redirect_uri: str, extra_params: dict[str, str]) -> str:
        parts = urlsplit(redirect_uri)
        q = parse_qsl(parts.query, keep_blank_values=True)
        for k, v in extra_params.items():
            if v:
                q.append((k, v))
        return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(q), parts.fragment))

    def exchange_token(
        self,
        form: dict[str, str],
        basic_auth: tuple[str, str] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        grant_type = form.get("grant_type", "")
        client_id = form.get("client_id") or (basic_auth[0] if basic_auth else "")
        client_secret = form.get("client_secret") or (basic_auth[1] if basic_auth else "")

        with self._lock:
            client = self.clients.get(client_id)
            if client and client.get("client_secret"):
                if not secrets.compare_digest(client_secret, client["client_secret"]):
                    return 401, {"error": "invalid_client", "error_description": "Invalid client secret."}

            if grant_type == "authorization_code":
                code = form.get("code", "")
                record = self.auth_codes.pop(code, None)
                if not record or record["expires_at"] < time.time():
                    return 400, {"error": "invalid_grant", "error_description": "Authorization code expired or invalid."}

                if record["client_id"] and client_id and record["client_id"] != client_id:
                    return 400, {"error": "invalid_grant", "error_description": "Client ID mismatch."}

                redirect_uri = form.get("redirect_uri", "")
                if record["redirect_uri"] and redirect_uri and record["redirect_uri"] != redirect_uri:
                    return 400, {"error": "invalid_grant", "error_description": "Redirect URI mismatch."}

                if record["code_challenge"]:
                    verifier = form.get("code_verifier", "")
                    if not verify_pkce_s256(verifier, record["code_challenge"]):
                        return 400, {"error": "invalid_grant", "error_description": "PKCE verification failed."}

                return 200, self._mint_tokens(
                    client_id=record["client_id"] or client_id,
                    scope=record["scope"],
                )

            if grant_type == "refresh_token":
                rt = form.get("refresh_token", "")
                record = self.refresh_tokens.get(rt)
                if not record:
                    return 400, {"error": "invalid_grant", "error_description": "Invalid refresh token."}
                return 200, self._mint_tokens(
                    client_id=record.get("client_id", client_id),
                    scope=record.get("scope", "mcp:tools"),
                    existing_refresh=rt,
                )

            return 400, {"error": "unsupported_grant_type", "error_description": f"Unsupported grant_type: {grant_type}"}

    def _mint_tokens(
        self,
        client_id: str,
        scope: str,
        existing_refresh: str | None = None,
    ) -> dict[str, Any]:
        access_token = f"pimcp_{secrets.token_urlsafe(32)}"
        refresh_token = existing_refresh or f"pimcp_rt_{secrets.token_urlsafe(32)}"
        self.access_tokens[access_token] = {
            "client_id": client_id,
            "scope": scope,
            "expires_at": time.time() + ACCESS_TOKEN_TTL,
        }
        self.refresh_tokens[refresh_token] = {
            "client_id": client_id,
            "scope": scope,
            "created_at": time.time(),
        }
        self._save()
        return {
            "access_token": access_token,
            "token_type": "Bearer",
            "expires_in": ACCESS_TOKEN_TTL,
            "refresh_token": refresh_token,
            "scope": scope,
        }

    def validate_bearer(self, auth_header: str) -> bool:
        if self.config.auth_mode == "none":
            return True
        if not auth_header.startswith("Bearer "):
            return False
        token = auth_header[7:].strip()
        if not token:
            return False
        if self.config.auth_mode == "bearer":
            return secrets.compare_digest(token, self.config.bearer_token)
        # OAuth mode also accepts the static bearer token as a convenience for curl/scripts
        if secrets.compare_digest(token, self.config.bearer_token):
            return True
        with self._lock:
            record = self.access_tokens.get(token)
            if not record:
                return False
            if record.get("expires_at", 0) < time.time():
                self.access_tokens.pop(token, None)
                return False
            return True
