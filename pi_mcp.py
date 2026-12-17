#!/usr/bin/env python3
"""Pi-MCP CLI entry point.

Run locally and expose via Tailscale Funnel (free static HTTPS) or ngrok (free static domain)
to give Gemini, Claude, ChatGPT, or any MCP-compatible web AI lightweight Pi-style access to your PC.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

from pi_mcp import __version__
from pi_mcp.config import Config
from pi_mcp.server import PiMCPServer


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="pi_mcp.py",
        description="Pi-MCP: Lightweight pi.dev-inspired local agent harness over MCP Streamable HTTP.",
    )
    parser.add_argument("--host", default=os.environ.get("PI_MCP_HOST", "127.0.0.1"), help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PI_MCP_PORT", "3847")), help="Bind port (default: 3847)")
    parser.add_argument("--cwd", default=os.environ.get("PI_MCP_ROOT", str(Path.cwd())), help="Workspace root directory (default: current directory)")
    parser.add_argument("--unrestricted", action="store_true", help="Allow reading/writing paths outside --cwd (full PC access)")
    parser.add_argument("--read-only", action="store_true", help="Disable write, edit, and bash tools (read + screenshot only)")
    parser.add_argument(
        "--auth",
        choices=("oauth", "bearer", "none"),
        default=os.environ.get("PI_MCP_AUTH", "oauth"),
        help="Authentication mode (default: oauth — required for Gemini/Claude/ChatGPT remote MCP)",
    )
    parser.add_argument(
        "--public-url",
        default=os.environ.get("PI_MCP_PUBLIC_URL", ""),
        help="Optional public HTTPS origin override (e.g. https://my-pc.tail1234.ts.net)",
    )
    parser.add_argument("--data-dir", default=os.environ.get("PI_MCP_DATA_DIR", str(Path.home() / ".pi-mcp")), help="Directory to store credentials and OAuth tokens")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    config = Config(
        host=args.host,
        port=args.port,
        root_dir=Path(args.cwd),
        unrestricted=args.unrestricted,
        read_only=args.read_only,
        auth_mode=args.auth,
        public_url=args.public_url,
        data_dir=Path(args.data_dir),
    )

    server = PiMCPServer(config)

    mode = (
        "READ-ONLY (read + screenshot)"
        if config.read_only
        else ("UNRESTRICTED FULL PC" if config.unrestricted else f"WORKSPACE ROOT ({config.root_dir})")
    )
    print("=" * 68)
    print(f"  Pi-MCP v{__version__} — Lightweight Pi.dev-style MCP Harness")
    print("=" * 68)
    print(f"  Local endpoint : http://{config.host}:{config.port}/mcp")
    if config.public_url:
        print(f"  Public MCP URL : {config.public_url.rstrip('/')}/mcp")
    print(f"  Access mode    : {mode}")
    print(f"  Auth mode      : {config.auth_mode}")
    print(f"  Tools enabled  : {', '.join(t['name'] for t in server.toolset.list_tools())}")
    print("-" * 68)
    if config.auth_mode == "oauth":
        print("  Gemini / Web MCP OAuth Credentials (saved in ~/.pi-mcp/config.json):")
        print(f"    Client ID       : {config.client_id}")
        print(f"    Client Secret   : {config.client_secret}")
        print(f"    Admin Passphrase: {config.admin_password}  <-- enter on consent popup")
        print(f"    Static Bearer   : {config.bearer_token}  (optional for curl/scripts)")
    elif config.auth_mode == "bearer":
        print(f"  Bearer Token   : {config.bearer_token}")
    else:
        print("  WARNING: --auth none is active. Do NOT expose publicly without auth!")
    print("-" * 68)
    print("  Free Static HTTPS Tunnel:")
    print(f"    Tailscale Funnel : tailscale funnel --bg {config.port}")
    print(f"    ngrok Static     : ngrok http --url=<your-free-domain>.ngrok-free.app {config.port}")
    print("=" * 68)
    print("  Listening... Press Ctrl+C to stop.\n")

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Pi-MCP...")
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
