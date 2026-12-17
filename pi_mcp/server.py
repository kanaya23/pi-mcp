"""MCP Streamable HTTP server (2025-06-18 / 2025-03-26) with built-in OAuth 2.1 and CORS."""

from __future__ import annotations

import base64
import json
import secrets
import sys
import threading
import time
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

from . import __version__
from .config import Config
from .oauth import OAuthStore
from .tools import PiToolset

SUPPORTED_PROTOCOL_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")


def _ts() -> str:
    return datetime.now().strftime("%H:%M:%S")


def _truncate_preview(val: Any, limit: int = 90) -> str:
    s = json.dumps(val, ensure_ascii=False)
    return s if len(s) <= limit else s[: limit - 3] + "..."


class PiMCPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, config: Config, quiet: bool = False) -> None:
        self.config = config
        self.quiet = quiet
        self.oauth = OAuthStore(config)
        self.toolset = PiToolset(config)
        self.sessions: set[str] = set()
        self._session_lock = threading.Lock()
        super().__init__((config.host, config.port), PiMCPRequestHandler)

    def log_event(self, message: str) -> None:
        if not self.quiet:
            print(f"[{_ts()}] {message}", flush=True)

    def handle_error(self, request: Any, client_address: Any) -> None:
        """Suppress benign client disconnects and socket aborts from spamming stderr."""
        exc_type, exc_val, _ = sys.exc_info()
        if exc_type is not None:
            if issubclass(exc_type, (ConnectionAbortedError, ConnectionResetError, BrokenPipeError)):
                return
            if issubclass(exc_type, OSError):
                winerror = getattr(exc_val, "winerror", None)
                errno = getattr(exc_val, "errno", None)
                # 10053 = WSAECONNABORTED, 10054 = WSAECONNRESET, 10058 = WSAESHUTDOWN, 32 = EPIPE
                if winerror in (10053, 10054, 10058) or errno in (10053, 10054, 32):
                    return
        super().handle_error(request, client_address)


class PiMCPRequestHandler(BaseHTTPRequestHandler):
    server: PiMCPServer
    protocol_version = "HTTP/1.1"

    def handle(self) -> None:
        """Handle multiple requests if necessary, cleanly closing on peer disconnects."""
        self.close_connection = True
        try:
            self.handle_one_request()
            while not self.close_connection:
                self.handle_one_request()
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            self.close_connection = True
        except OSError as exc:
            if getattr(exc, "winerror", None) in (10053, 10054, 10058) or exc.errno in (10053, 10054, 32):
                self.close_connection = True
            else:
                raise

    def log_message(self, format: str, *args: Any) -> None:
        # Emit every HTTP request (method, path, status) so OAuth/discovery
        # traffic from remote MCP clients is visible in the terminal.
        self.server.log_event(f"HTTP {format % args}")

    # ---- Helpers ----

    def _public_origin(self) -> str:
        if self.server.config.public_url:
            return self.server.config.public_url.rstrip("/")
        proto = (
            self.headers.get("X-Forwarded-Proto", "").split(",")[0].strip()
            or "http"
        )
        host = (
            self.headers.get("X-Forwarded-Host", "").split(",")[0].strip()
            or self.headers.get("Host", "").strip()
            or f"{self.server.config.host}:{self.server.config.port}"
        )
        return f"{proto}://{host}"

    def _cors_headers(self) -> dict[str, str]:
        origin = self.headers.get("Origin") or "*"
        return {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": (
                "Content-Type, Authorization, Mcp-Session-Id, "
                "MCP-Protocol-Version, Last-Event-ID, Accept"
            ),
            "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
            "Access-Control-Max-Age": "86400",
        }

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        try:
            self.send_response(status)
            for k, v in self._cors_headers().items():
                self.send_header(k, v)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            if body:
                self.wfile.write(body)
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            self.close_connection = True
        except OSError as exc:
            if getattr(exc, "winerror", None) in (10053, 10054, 10058) or exc.errno in (10053, 10054, 32):
                self.close_connection = True
            else:
                raise

    def _send_json(
        self,
        status: int,
        payload: Any,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, raw, "application/json; charset=utf-8", extra_headers)

    def _read_body(self) -> bytes:
        try:
            te = (self.headers.get("Transfer-Encoding") or "").lower()
            if "chunked" in te:
                chunks: list[bytes] = []
                while True:
                    line = self.rfile.readline()
                    if not line:
                        break
                    size_str = line.split(b";", 1)[0].strip()
                    if not size_str:
                        continue
                    size = int(size_str, 16)
                    if size == 0:
                        while True:
                            trailer = self.rfile.readline()
                            if not trailer or trailer in (b"\r\n", b"\n"):
                                break
                        break
                    chunks.append(self.rfile.read(size))
                    self.rfile.read(2)  # trailing CRLF
                return b"".join(chunks)
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return b""
            return self.rfile.read(length)
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            self.close_connection = True
            return b""
        except OSError as exc:
            if getattr(exc, "winerror", None) in (10053, 10054, 10058) or exc.errno in (10053, 10054, 32):
                self.close_connection = True
                return b""
            raise

    def _parse_basic_auth(self) -> tuple[str, str] | None:
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Basic "):
            return None
        try:
            decoded = base64.b64decode(auth[6:].strip()).decode("utf-8")
            user, sep, pwd = decoded.partition(":")
            return (user, pwd) if sep else None
        except Exception:
            return None

    def _require_auth(self) -> bool:
        auth_header = self.headers.get("Authorization", "")
        if self.server.oauth.validate_bearer(auth_header):
            return True
        # An unauthenticated POST may still carry an unread body. If we leave
        # the connection alive, those bytes get parsed as the next request line
        # (e.g. "cd" from a chunk size) and desync the stream. Close it instead.
        self.close_connection = True
        origin = self._public_origin()
        www_auth = (
            f'Bearer resource_metadata="{origin}/.well-known/oauth-protected-resource", '
            'scope="mcp:tools"'
        )
        self._send_json(
            HTTPStatus.UNAUTHORIZED,
            {"error": "unauthorized", "message": "Valid Bearer token required."},
            extra_headers={"WWW-Authenticate": www_auth, "Connection": "close"},
        )
        return False

    # ---- HTTP Verbs ----

    def do_HEAD(self) -> None:
        path = urlsplit(self.path).path
        if path == "/mcp":
            if not self.server.oauth.validate_bearer(self.headers.get("Authorization", "")):
                origin = self._public_origin()
                www_auth = (
                    f'Bearer resource_metadata="{origin}/.well-known/oauth-protected-resource", '
                    'scope="mcp:tools"'
                )
                self._send_bytes(
                    HTTPStatus.UNAUTHORIZED, b"", "application/json", {"WWW-Authenticate": www_auth}
                )
                return
            self._send_bytes(HTTPStatus.OK, b"", "application/json")
            return
        self._send_bytes(HTTPStatus.OK, b"", "text/plain")

    def do_OPTIONS(self) -> None:
        self._send_bytes(HTTPStatus.NO_CONTENT, b"", "text/plain")

    def do_GET(self) -> None:
        parsed = urlsplit(self.path)
        path = parsed.path
        origin = self._public_origin()

        if path in ("/", "/health"):
            self._send_json(
                HTTPStatus.OK,
                {
                    "name": "pi-mcp",
                    "version": __version__,
                    "status": "ok",
                    "mcp_url": f"{origin}/mcp",
                    "auth_mode": self.server.config.auth_mode,
                    "read_only": self.server.config.read_only,
                    "unrestricted": self.server.config.unrestricted,
                    "tools": [t["name"] for t in self.server.toolset.list_tools()],
                },
            )
            return

        if path in (
            "/.well-known/oauth-protected-resource",
            "/.well-known/oauth-protected-resource/mcp",
        ):
            self._send_json(
                HTTPStatus.OK, self.server.oauth.protected_resource_metadata(origin)
            )
            return

        if path in (
            "/.well-known/oauth-authorization-server",
            "/.well-known/openid-configuration",
        ):
            self._send_json(
                HTTPStatus.OK, self.server.oauth.authorization_server_metadata(origin)
            )
            return

        if path == "/oauth/authorize":
            qs = {k: v[0] for k, v in parse_qs(parsed.query, keep_blank_values=True).items()}
            page = self.server.oauth.render_consent_page(qs)
            self._send_bytes(HTTPStatus.OK, page.encode("utf-8"), "text/html; charset=utf-8")
            return

        if path == "/mcp":
            if not self._require_auth():
                return
            accept = self.headers.get("Accept", "")
            if "text/event-stream" not in accept:
                self._send_json(
                    HTTPStatus.METHOD_NOT_ALLOWED,
                    {"error": "Use POST /mcp for JSON-RPC requests or Accept: text/event-stream for SSE."},
                )
                return
            # Lightweight SSE stream for MCP Streamable HTTP clients that open a listener
            try:
                self.send_response(HTTPStatus.OK)
                for k, v in self._cors_headers().items():
                    self.send_header(k, v)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                self.wfile.write(b": connected\n\n")
                self.wfile.flush()
                for _ in range(120):
                    time.sleep(15)
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            finally:
                self.close_connection = True
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Not found: {path}"})

    def do_DELETE(self) -> None:
        path = urlsplit(self.path).path
        if path == "/mcp":
            if not self._require_auth():
                return
            sid = self.headers.get("Mcp-Session-Id", "")
            if sid:
                with self.server._session_lock:
                    self.server.sessions.discard(sid)
            self._send_bytes(HTTPStatus.NO_CONTENT, b"", "text/plain")
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Not found: {path}"})

    def do_POST(self) -> None:
        path = urlsplit(self.path).path

        if path == "/oauth/register":
            try:
                body = json.loads(self._read_body().decode("utf-8") or "{}")
            except Exception:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_client_metadata"})
                return
            reg = self.server.oauth.register_client(body)
            self.server.log_event(f"OAUTH register client_id={reg['client_id']} name={reg['client_name']!r}")
            self._send_json(HTTPStatus.CREATED, reg)
            return

        if path == "/oauth/authorize":
            raw = self._read_body().decode("utf-8", errors="replace")
            form = {k: v[0] for k, v in parse_qs(raw, keep_blank_values=True).items()}
            redirect_uri = form.get("redirect_uri", "")
            state = form.get("state", "")
            decision = form.get("decision", "deny")

            if decision != "approve":
                if redirect_uri:
                    loc = self.server.oauth.build_redirect_url(
                        redirect_uri, {"error": "access_denied", "state": state}
                    )
                    self._send_bytes(HTTPStatus.FOUND, b"", "text/plain", {"Location": loc})
                else:
                    self._send_json(HTTPStatus.FORBIDDEN, {"error": "access_denied"})
                return

            password = form.get("password", "")
            if not secrets.compare_digest(password, self.server.config.admin_password):
                page = self.server.oauth.render_consent_page(
                    form, error="Incorrect passphrase. Check your Pi-MCP terminal output."
                )
                self._send_bytes(HTTPStatus.OK, page.encode("utf-8"), "text/html; charset=utf-8")
                return

            code = self.server.oauth.issue_auth_code(form)
            self.server.log_event(f"OAUTH approved client_id={form.get('client_id', '')}")
            loc = self.server.oauth.build_redirect_url(
                redirect_uri, {"code": code, "state": state}
            )
            self._send_bytes(HTTPStatus.FOUND, b"", "text/plain", {"Location": loc})
            return

        if path == "/oauth/token":
            raw = self._read_body().decode("utf-8", errors="replace")
            ctype = self.headers.get("Content-Type", "")
            if "application/json" in ctype:
                try:
                    data = json.loads(raw or "{}")
                    form = {str(k): str(v) for k, v in data.items()}
                except Exception:
                    form = {}
            else:
                form = {k: v[0] for k, v in parse_qs(raw, keep_blank_values=True).items()}

            status, payload = self.server.oauth.exchange_token(form, self._parse_basic_auth())
            self._send_json(
                status,
                payload,
                extra_headers={"Cache-Control": "no-store", "Pragma": "no-cache"},
            )
            return

        if path == "/mcp":
            if not self._require_auth():
                return
            self._handle_mcp_post()
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Not found: {path}"})

    # ---- MCP JSON-RPC 2.0 Handler ----

    def _handle_mcp_post(self) -> None:
        raw = self._read_body()
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": f"Parse error: {exc}"},
                },
            )
            return

        if isinstance(payload, list):
            responses = []
            extra_headers: dict[str, str] = {}
            for item in payload:
                resp, hdrs = self._dispatch_rpc(item)
                extra_headers.update(hdrs)
                if resp is not None:
                    responses.append(resp)
            if not responses:
                self._send_bytes(HTTPStatus.ACCEPTED, b"", "text/plain", extra_headers)
            else:
                self._send_json(HTTPStatus.OK, responses, extra_headers)
            return

        if not isinstance(payload, dict):
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32600, "message": "Invalid Request"},
                },
            )
            return

        resp, extra_headers = self._dispatch_rpc(payload)
        if resp is None:
            self._send_bytes(HTTPStatus.ACCEPTED, b"", "text/plain", extra_headers)
        else:
            self._send_json(HTTPStatus.OK, resp, extra_headers)

    def _dispatch_rpc(self, req: dict[str, Any]) -> tuple[dict[str, Any] | None, dict[str, str]]:
        method = req.get("method", "")
        params = req.get("params") or {}
        req_id = req.get("id")
        is_notification = "id" not in req
        headers: dict[str, str] = {}

        if method == "notifications/initialized":
            return None, headers

        if method == "ping":
            return ({"jsonrpc": "2.0", "id": req_id, "result": {}}, headers)

        if method == "initialize":
            client_ver = params.get("protocolVersion")
            negotiated = (
                client_ver
                if client_ver in SUPPORTED_PROTOCOL_VERSIONS
                else SUPPORTED_PROTOCOL_VERSIONS[0]
            )
            session_id = secrets.token_hex(16)
            with self.server._session_lock:
                self.server.sessions.add(session_id)
            headers["Mcp-Session-Id"] = session_id
            client_info = params.get("clientInfo", {})
            self.server.log_event(
                f"MCP initialize client={client_info.get('name', 'unknown')} protocol={negotiated}"
            )
            result = {
                "protocolVersion": negotiated,
                "capabilities": {
                    "tools": {"listChanged": False},
                    "prompts": {"listChanged": False},
                    "resources": {"listChanged": False},
                },
                "serverInfo": {
                    "name": "pi-mcp",
                    "version": __version__,
                },
                "instructions": self.server.toolset.get_system_instructions(),
            }
            return (None if is_notification else {"jsonrpc": "2.0", "id": req_id, "result": result}), headers

        if method == "tools/list":
            result = {"tools": self.server.toolset.list_tools()}
            return (None if is_notification else {"jsonrpc": "2.0", "id": req_id, "result": result}), headers

        if method == "tools/call":
            tool_name = str(params.get("name") or "")
            tool_args = params.get("arguments") or {}
            if not isinstance(tool_args, dict):
                tool_args = {}
            self.server.log_event(f"TOOL {tool_name} args={_truncate_preview(tool_args)}")
            result = self.server.toolset.call_tool(tool_name, tool_args)
            status = "ERR" if result.get("isError") else "OK"
            self.server.log_event(f"TOOL {tool_name} -> {status}")
            return (None if is_notification else {"jsonrpc": "2.0", "id": req_id, "result": result}), headers

        if method == "prompts/list":
            prompts = [
                {
                    "name": "pi-harness",
                    "description": "Minimal Pi.dev-style system instructions for using local PC tools.",
                }
            ]
            return (None if is_notification else {"jsonrpc": "2.0", "id": req_id, "result": {"prompts": prompts}}), headers

        if method == "prompts/get":
            name = params.get("name")
            if name == "pi-harness":
                result = {
                    "description": "Minimal Pi.dev-style local agent harness prompt",
                    "messages": [
                        {
                            "role": "user",
                            "content": {
                                "type": "text",
                                "text": self.server.toolset.get_system_instructions(),
                            },
                        }
                    ],
                }
                return (None if is_notification else {"jsonrpc": "2.0", "id": req_id, "result": result}), headers
            return (
                None
                if is_notification
                else {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": f"Unknown prompt: {name}"},
                }
            ), headers

        if method == "resources/list":
            return (None if is_notification else {"jsonrpc": "2.0", "id": req_id, "result": {"resources": []}}), headers

        if is_notification:
            return None, headers

        return (
            {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": f"Method not found: {method}"},
            },
            headers,
        )
