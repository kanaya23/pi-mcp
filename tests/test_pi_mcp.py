"""End-to-end automated tests for Pi-MCP (OAuth 2.1, MCP Streamable HTTP, and Pi tools)."""

from __future__ import annotations

import base64
import hashlib
import http.client
import json
import secrets
import struct
import tempfile
import threading
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlencode, urlsplit

from pi_mcp.config import Config
from pi_mcp.server import PiMCPServer


def _make_minimal_png(width: int = 8, height: int = 8) -> bytes:
    """Create a valid minimal RGB PNG with pure stdlib (no Pillow required)."""
    raw = b"".join(b"\x00" + b"\x20\x80\xff" * width for _ in range(height))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack("!IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def _pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(32)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


class PiMCPTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmpdir.name) / "workspace"
        self.data = Path(self.tmpdir.name) / "data"
        self.root.mkdir()
        self.data.mkdir()

        self.config = Config(
            host="127.0.0.1",
            port=0,
            root_dir=self.root,
            data_dir=self.data,
            auth_mode="oauth",
            public_url="https://test-pc.tailnet.ts.net",
        )
        self.server = PiMCPServer(self.config, quiet=True)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.tmpdir.cleanup()

    def _req(
        self,
        method: str,
        path: str,
        body: bytes | str | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        hdrs = headers or {}
        if isinstance(body, str):
            body = body.encode("utf-8")
        conn.request(method, path, body=body, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        out_headers = {k.lower(): v for k, v in resp.getheaders()}
        conn.close()
        return resp.status, out_headers, data

    def _rpc(self, token: str, method: str, params: dict | None = None, req_id: int | None = 1):
        payload: dict = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        if req_id is not None:
            payload["id"] = req_id
        status, headers, raw = self._req(
            "POST",
            "/mcp",
            body=json.dumps(payload),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
            },
        )
        return status, headers, (json.loads(raw.decode("utf-8")) if raw else None)

    def test_oauth_discovery_dcr_pkce_and_refresh(self) -> None:
        # 1. Unauthenticated /mcp returns 401 + WWW-Authenticate
        status, headers, _ = self._req("POST", "/mcp", body="{}")
        self.assertEqual(status, 401)
        self.assertIn("oauth-protected-resource", headers.get("www-authenticate", ""))

        # 2. Well-known metadata
        status, _, raw = self._req("GET", "/.well-known/oauth-protected-resource")
        self.assertEqual(status, 200)
        prm = json.loads(raw)
        self.assertEqual(prm["resource"], "https://test-pc.tailnet.ts.net/mcp")
        self.assertIn("offline_access", prm["scopes_supported"])

        status, _, raw = self._req("GET", "/.well-known/oauth-authorization-server")
        self.assertEqual(status, 200)
        asm = json.loads(raw)
        self.assertEqual(asm["token_endpoint"], "https://test-pc.tailnet.ts.net/oauth/token")
        self.assertIn("offline_access", asm["scopes_supported"])

        # 3. Dynamic Client Registration
        status, _, raw = self._req(
            "POST",
            "/oauth/register",
            body=json.dumps({"client_name": "Gemini Web", "redirect_uris": ["https://gemini.google.com/callback"]}),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 201)
        reg = json.loads(raw)
        client_id = reg["client_id"]

        # 4. Consent + PKCE S256
        verifier, challenge = _pkce_pair()
        form = urlencode(
            {
                "client_id": client_id,
                "redirect_uri": "https://gemini.google.com/callback",
                "response_type": "code",
                "scope": "mcp:tools",
                "state": "xyz123",
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "password": self.config.admin_password,
                "decision": "approve",
            }
        )
        status, headers, _ = self._req(
            "POST",
            "/oauth/authorize",
            body=form,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        self.assertEqual(status, 302)
        loc = headers["location"]
        qs = parse_qs(urlsplit(loc).query)
        self.assertEqual(qs["state"][0], "xyz123")
        code = qs["code"][0]

        # 5. Token exchange
        token_form = urlencode(
            {
                "grant_type": "authorization_code",
                "code": code,
                "client_id": client_id,
                "redirect_uri": "https://gemini.google.com/callback",
                "code_verifier": verifier,
            }
        )
        status, _, raw = self._req(
            "POST",
            "/oauth/token",
            body=token_form,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        self.assertEqual(status, 200)
        tok = json.loads(raw)
        self.assertIn("access_token", tok)
        self.assertIn("refresh_token", tok)

        # 6. Refresh token
        refresh_form = urlencode(
            {
                "grant_type": "refresh_token",
                "refresh_token": tok["refresh_token"],
                "client_id": client_id,
            }
        )
        status, _, raw = self._req(
            "POST",
            "/oauth/token",
            body=refresh_form,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        self.assertEqual(status, 200)
        self.assertIn("access_token", json.loads(raw))

    def test_static_client_credentials_flow(self) -> None:
        verifier, challenge = _pkce_pair()
        form = urlencode(
            {
                "client_id": self.config.client_id,
                "redirect_uri": "https://gemini.google.com/callback",
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "password": self.config.admin_password,
                "decision": "approve",
            }
        )
        status, headers, _ = self._req(
            "POST",
            "/oauth/authorize",
            body=form,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        self.assertEqual(status, 302)
        code = parse_qs(urlsplit(headers["location"]).query)["code"][0]

        basic = base64.b64encode(
            f"{self.config.client_id}:{self.config.client_secret}".encode("utf-8")
        ).decode("ascii")
        token_form = urlencode(
            {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": "https://gemini.google.com/callback",
                "code_verifier": verifier,
            }
        )
        status, _, raw = self._req(
            "POST",
            "/oauth/token",
            body=token_form,
            headers={
                "Content-Type": "application/x-www-form-urlencoded",
                "Authorization": f"Basic {basic}",
            },
        )
        self.assertEqual(status, 200)
        self.assertIn("access_token", json.loads(raw))

    def test_mcp_handshake_and_all_tools(self) -> None:
        token = self.config.bearer_token

        # Initialize
        status, headers, data = self._rpc(
            token,
            "initialize",
            {"protocolVersion": "2025-06-18", "clientInfo": {"name": "test-client"}},
        )
        self.assertEqual(status, 200)
        self.assertIn("mcp-session-id", headers)
        self.assertEqual(data["result"]["serverInfo"]["name"], "pi-mcp")

        # Notification returns 202 Accepted
        status, _, _ = self._rpc(token, "notifications/initialized", req_id=None)
        self.assertEqual(status, 202)

        # Tools list & MCP annotations
        status, _, data = self._rpc(token, "tools/list")
        tools_by_name = {t["name"]: t for t in data["result"]["tools"]}
        self.assertEqual(
            set(tools_by_name.keys()),
            {"read", "find", "grep", "write", "edit", "bash", "screenshot"},
        )
        for ro_tool in ("read", "find", "grep", "screenshot"):
            ann = tools_by_name[ro_tool].get("annotations", {})
            self.assertTrue(ann.get("readOnlyHint"), f"{ro_tool} must set readOnlyHint=True")
            self.assertFalse(ann.get("destructiveHint", True), f"{ro_tool} must set destructiveHint=False")
        for rw_tool in ("write", "edit", "bash"):
            ann = tools_by_name[rw_tool].get("annotations", {})
            self.assertFalse(ann.get("readOnlyHint", True), f"{rw_tool} must set readOnlyHint=False")
            self.assertTrue(ann.get("destructiveHint"), f"{rw_tool} must set destructiveHint=True")

        # Write
        _, _, data = self._rpc(
            token,
            "tools/call",
            {"name": "write", "arguments": {"path": "sub/hello.txt", "content": "line1\nline2\nline3\n"}},
        )
        self.assertFalse(data["result"].get("isError", False))

        # Read text with offset & limit
        _, _, data = self._rpc(
            token,
            "tools/call",
            {"name": "read", "arguments": {"path": "sub/hello.txt", "offset": 2, "limit": 1}},
        )
        text = data["result"]["content"][0]["text"]
        self.assertIn("2: line2", text)
        self.assertNotIn("1: line1", text)

        # Edit
        _, _, data = self._rpc(
            token,
            "tools/call",
            {"name": "edit", "arguments": {"path": "sub/hello.txt", "oldText": "line2", "newText": "LINE_TWO"}},
        )
        self.assertFalse(data["result"].get("isError", False))
        self.assertIn("+LINE_TWO", data["result"]["content"][0]["text"])

        # Bash
        _, _, data = self._rpc(
            token,
            "tools/call",
            {"name": "bash", "arguments": {"command": "echo pi-mcp-ok"}},
        )
        self.assertFalse(data["result"].get("isError", False))
        self.assertIn("pi-mcp-ok", data["result"]["content"][0]["text"])

        # Read image file -> returns MCP image content block
        png_bytes = _make_minimal_png()
        img_file = self.root / "sample.png"
        img_file.write_bytes(png_bytes)
        _, _, data = self._rpc(
            token,
            "tools/call",
            {"name": "read", "arguments": {"path": "sample.png"}},
        )
        blocks = data["result"]["content"]
        img_blocks = [b for b in blocks if b["type"] == "image"]
        self.assertEqual(len(img_blocks), 1)
        self.assertEqual(img_blocks[0]["mimeType"], "image/png")
        self.assertGreater(len(base64.b64decode(img_blocks[0]["data"])), 20)

        # Screenshot (mock screen capture backend for headless test environments)
        with patch.object(self.server.toolset, "_capture_screen_bytes", return_value=(png_bytes, "image/png")):
            _, _, data = self._rpc(
                token,
                "tools/call",
                {"name": "screenshot", "arguments": {"save_path": "shots/screen.png"}},
            )
        self.assertFalse(data["result"].get("isError", False))
        img_blocks = [b for b in data["result"]["content"] if b["type"] == "image"]
        self.assertEqual(len(img_blocks), 1)
        self.assertTrue((self.root / "shots/screen.png").is_file())

        # Workspace jail blocks path escape
        _, _, data = self._rpc(
            token,
            "tools/call",
            {"name": "read", "arguments": {"path": "../outside.txt"}},
        )
        self.assertTrue(data["result"].get("isError", False))
        self.assertIn("outside workspace root", data["result"]["content"][0]["text"])

    def test_chunked_transfer_encoding_body(self) -> None:
        """Tailscale Funnel proxies HTTP/2 -> HTTP/1.1 with chunked bodies (no Content-Length)."""
        token = self.config.bearer_token
        payload = json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {"protocolVersion": "2025-06-18", "clientInfo": {"name": "chunked"}},
            }
        ).encode("utf-8")

        # Encode as two chunks plus a 0-size terminator with a trailer.
        split = len(payload) // 2
        raw = b""
        for part in (payload[:split], payload[split:]):
            raw += f"{len(part):X}".encode("ascii") + b"\r\n" + part + b"\r\n"
        raw += b"0\r\nX-Trailer: ok\r\n\r\n"

        status, headers, body = self._req(
            "POST",
            "/mcp",
            body=raw,
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
                "Transfer-Encoding": "chunked",
            },
        )
        self.assertEqual(status, 200)
        self.assertIn("mcp-session-id", headers)
        result = json.loads(body.decode("utf-8"))
        self.assertEqual(result["result"]["serverInfo"]["name"], "pi-mcp")

    def test_head_mcp_and_unauthorized_connection_close(self) -> None:
        """HEAD /mcp must not 501; unauthenticated 401s must close the socket."""
        token = self.config.bearer_token

        # Authorized HEAD -> 200, empty body.
        status, _, body = self._req("HEAD", "/mcp", headers={"Authorization": f"Bearer {token}"})
        self.assertEqual(status, 200)
        self.assertEqual(body, b"")

        # Unauthorized HEAD -> 401 with WWW-Authenticate.
        status, headers, body = self._req("HEAD", "/mcp")
        self.assertEqual(status, 401)
        self.assertIn("www-authenticate", headers)
        self.assertEqual(body, b"")

        # Unauthorized POST with a body must advertise Connection: close so
        # the unread request body cannot desync the next keep-alive request.
        status, headers, _ = self._req(
            "POST", "/mcp", body="{}", headers={"Content-Type": "application/json"}
        )
        self.assertEqual(status, 401)
        self.assertEqual(headers.get("connection", "").lower(), "close")

    def test_bash_chained_commands_and_cross_platform_fallbacks(self) -> None:
        """Verify bash tool handles &&, ||, and POSIX syntax on all platforms including Windows."""
        token = self.config.bearer_token

        # Test && chaining
        _, _, data = self._rpc(
            token,
            "tools/call",
            {"name": "bash", "arguments": {"command": "echo step_one && echo step_two"}},
        )
        self.assertFalse(data["result"].get("isError", False))
        text = data["result"]["content"][0]["text"]
        self.assertIn("step_one", text)
        self.assertIn("step_two", text)

        # Test || operator and the exact command pattern sent by remote agents
        _, _, data = self._rpc(
            token,
            "tools/call",
            {"name": "bash", "arguments": {"command": "git status 2>&1 || dir /b 2>&1 || ls -la 2>&1"}},
        )
        self.assertFalse(data["result"].get("isError", False))
        self.assertIn("exit_code=0", data["result"]["content"][0]["text"])

    def test_abrupt_client_socket_disconnect_clean_handling(self) -> None:
        """Verify abrupt client connection drops (WinError 10053/10054/RST) do not crash or corrupt the server."""
        import socket
        # 1. Connect and send a complete request, then close the socket immediately
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.connect(("127.0.0.1", self.port))
        req = b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n"
        s.sendall(req)
        s.recv(1024)
        # Abruptly reset/close the connection (RST via SO_LINGER 0)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        s.close()

        # 2. Server must remain fully healthy for subsequent requests
        status, _, raw = self._req("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw.decode("utf-8"))["status"], "ok")

    def test_find_grep_binary_guard_and_line_endings(self) -> None:
        """Verify read-only find/grep tools, binary read guard, and LF/CRLF preservation."""
        token = self.config.bearer_token

        # Create LF and CRLF files plus a binary file
        lf_file = self.root / "unix.sh"
        crlf_file = self.root / "win.bat"
        bin_file = self.root / "blob.bin"
        lf_file.write_bytes(b"#!/bin/sh\necho hello\n")
        crlf_file.write_bytes(b"@echo off\r\necho hello\r\n")
        bin_file.write_bytes(b"\x00\x01\x02BINARY\x00DATA")

        # 1. Binary guard in read
        _, _, data = self._rpc(token, "tools/call", {"name": "read", "arguments": {"path": "blob.bin"}})
        self.assertFalse(data["result"].get("isError", False))
        self.assertIn("Binary file skipped", data["result"]["content"][0]["text"])

        # 2. Edit preserves LF on Unix file
        _, _, data = self._rpc(
            token,
            "tools/call",
            {"name": "edit", "arguments": {"path": "unix.sh", "oldText": "echo hello", "newText": "echo world"}},
        )
        self.assertFalse(data["result"].get("isError", False))
        self.assertEqual(lf_file.read_bytes(), b"#!/bin/sh\necho world\n")

        # 3. Edit preserves CRLF on Windows file even with LF oldText
        _, _, data = self._rpc(
            token,
            "tools/call",
            {"name": "edit", "arguments": {"path": "win.bat", "oldText": "@echo off\necho hello", "newText": "@echo off\necho world"}},
        )
        self.assertFalse(data["result"].get("isError", False))
        self.assertEqual(crlf_file.read_bytes(), b"@echo off\r\necho world\r\n")

        # 4. find tool
        _, _, data = self._rpc(token, "tools/call", {"name": "find", "arguments": {"pattern": "*.sh"}})
        self.assertFalse(data["result"].get("isError", False))
        text = data["result"]["content"][0]["text"]
        self.assertIn("unix.sh", text)
        self.assertNotIn("win.bat", text)

        # 5. grep tool skips binary files and finds text matches
        _, _, data = self._rpc(token, "tools/call", {"name": "grep", "arguments": {"pattern": "echo world"}})
        self.assertFalse(data["result"].get("isError", False))
        text = data["result"]["content"][0]["text"]
        self.assertIn("unix.sh:2:", text)
        self.assertIn("win.bat:2:", text)
        self.assertNotIn("blob.bin", text)


if __name__ == "__main__":
    unittest.main()
