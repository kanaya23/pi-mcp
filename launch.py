#!/usr/bin/env python3
"""One-click Pi-MCP launcher: local server + public Tailscale Funnel + live telemetry.

Run: python launch.py   (or double-click START-PiMCP.bat)
Stop: press Ctrl+C — this shuts down the server AND removes the public tunnel.
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

FUNNEL_PORT = 443   # standard HTTPS — cloud MCP clients (Gemini/Claude) reject custom ports
LOCAL_PORT = 3847   # Pi-MCP local listener
BACKUP_PORT = 8443  # temporary home for any private serve displaced from 443


def init_windows_terminal() -> None:
    if sys.platform == "win32":
        try:
            if hasattr(sys.stdout, "reconfigure"):
                sys.stdout.reconfigure(encoding="utf-8", errors="replace")
            if hasattr(sys.stderr, "reconfigure"):
                sys.stderr.reconfigure(encoding="utf-8", errors="replace")
            kernel32 = ctypes.windll.kernel32
            h = kernel32.GetStdHandle(-11)
            mode = ctypes.c_ulong()
            if kernel32.GetConsoleMode(h, ctypes.byref(mode)):
                kernel32.SetConsoleMode(h, mode.value | 0x0004)  # VT100
        except Exception:
            pass


def log(message: str) -> None:
    print(f"[{datetime.now():%H:%M:%S}] {message}", flush=True)


def find_tailscale() -> str:
    found = shutil.which("tailscale")
    if found:
        return found
    for candidate in (
        r"C:\Program Files\Tailscale\tailscale.exe",
        r"C:\Program Files (x86)\Tailscale\tailscale.exe",
    ):
        if Path(candidate).is_file():
            return candidate
    raise RuntimeError("Tailscale CLI not found. Install it from https://tailscale.com/download")


def detect_dns_name(ts: str) -> str:
    try:
        output = subprocess.check_output([ts, "status", "--json"], text=True, timeout=20)
        dns = json.loads(output).get("Self", {}).get("DNSName", "").rstrip(".")
        if dns:
            return dns
    except Exception as exc:
        log(f"WARN: DNS auto-detect failed ({exc})")
    entered = input("Enter your Tailscale DNS name (e.g. my-pc.tail12345.ts.net): ").strip().rstrip(".")
    if not entered:
        raise RuntimeError("No Tailscale DNS name provided.")
    return entered


def _serve_handlers(ts: str) -> dict[str, str]:
    """Return {host:port -> proxy target} for every path in the current serve config."""
    try:
        out = subprocess.check_output([ts, "serve", "status", "--json"], text=True, timeout=20)
        web = json.loads(out).get("Web", {})
    except Exception:
        return {}
    handlers: dict[str, str] = {}
    for hostport, cfg in web.items():
        for path, h in (cfg.get("Handlers") or {}).items():
            target = h.get("Proxy") if isinstance(h, dict) else ""
            if target:
                handlers[hostport] = target
    return handlers


def migrate_443(ts: str) -> str:
    """Move any private `serve` off :443 so the public Funnel can own it.

    Tailscale forbids Serve and Funnel on the same port. Sunshine currently sits
    on :443 as a private serve, so stage it on BACKUP_PORT and clear :443. The
    original target is returned and restored on shutdown.
    """
    for hostport, target in _serve_handlers(ts).items():
        if hostport.endswith(":443"):
            # A stale Pi-MCP funnel on :443 (self target) is not a service to
            # preserve — just clear it; there is nothing to stage or restore.
            if str(LOCAL_PORT) in target:
                subprocess.run(
                    [ts, "funnel", "--https=443", "off"],
                    capture_output=True, text=True, timeout=30,
                )
                return ""
            # Clear any orphaned backup left by a prior crash before staging.
            subprocess.run(
                [ts, "serve", f"--https={BACKUP_PORT}", "off"],
                capture_output=True, text=True, timeout=30,
            )
            log(f"Moving private serve on :443 ({target}) -> :{BACKUP_PORT} temporarily")
            stage = subprocess.run(
                [ts, "serve", "--bg", f"--https={BACKUP_PORT}", "--yes", target],
                capture_output=True, text=True, timeout=30,
            )
            if stage.returncode != 0:
                raise RuntimeError(
                    f"Could not stage displaced serve on :{BACKUP_PORT}: "
                    f"{(stage.stderr or stage.stdout).strip()}"
                )
            subprocess.run(
                [ts, "serve", f"--https=443", "off"],
                capture_output=True, text=True, timeout=30,
            )
            return target
    return ""


def restore_443(ts: str, target: str) -> None:
    """Undo migrate_443: put the displaced serve back on :443, free BACKUP_PORT."""
    if not target:
        return
    try:
        subprocess.run(
            [ts, "serve", "--bg", "--https=443", "--yes", target],
            capture_output=True, text=True, timeout=30,
        )
        subprocess.run(
            [ts, "serve", f"--https={BACKUP_PORT}", "off"],
            capture_output=True, text=True, timeout=30,
        )
        log(f"Restored private serve on :443 ({target}); freed :{BACKUP_PORT}")
    except Exception as exc:
        log(f"WARN: could not restore private serve on :443: {exc}")
        log(f'  Manual restore: "{ts}" serve --bg --https=443 --yes "{target}"')


def prompt_project_path() -> Path:
    default = Path(os.environ.get("PI_MCP_ROOT", str(Path.cwd()))).expanduser()
    while True:
        raw = input(f"Project path to expose  [Enter = {default}]: ").strip()
        path = Path(raw).expanduser() if raw else default
        try:
            path = path.resolve()
        except OSError:
            path = path.absolute()
        if path.is_dir():
            return path
        print(f"  ! Not a folder: {path} — try again.")


def print_telemetry(config, public_url: str, project: Path) -> None:
    print()
    print("=" * 74)
    print("  PASTE THESE INTO GEMINI / CLAUDE / CHATGPT")
    print("=" * 74)
    print(f"  MCP server URL   : {public_url}/mcp")
    print(f"  Client ID        : {config.client_id}")
    print(f"  Client Secret    : {config.client_secret}")
    print(f"  Admin Passphrase : {config.admin_password}   <-- enter on the consent popup")
    print(f"  Bearer token     : {config.bearer_token}   (optional; curl/scripts)")
    print("-" * 74)
    print(f"  Workspace root   : {project}")
    print("  Access mode      : jailed to the workspace above")
    print("  Auth             : OAuth 2.1 + PKCE (DCR supported; ID/secret optional)")
    print("=" * 74)
    print("  Live tool-call logs stream below. Press Ctrl+C to stop everything.")
    print("=" * 74)
    print()


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="One-click Pi-MCP launcher with Tailscale Funnel")
    p.add_argument("--path", help="Project/workspace path to expose (skips the prompt)")
    p.add_argument("--no-funnel", action="store_true", help="Local server only; skip Tailscale Funnel")
    return p.parse_args()


def main() -> int:
    args = parse_args()
    init_windows_terminal()

    print("=" * 74)
    print("  Pi-MCP LAUNCHER  —  local agent harness over Tailscale Funnel")
    print("=" * 74)

    # 1. Ask which project path to expose (optional, default = current folder).
    try:
        if args.path:
            project = Path(args.path).expanduser().resolve()
            if not project.is_dir():
                raise RuntimeError(f"Not a folder: {project}")
        else:
            project = prompt_project_path()
    except (RuntimeError, KeyboardInterrupt):
        print("\nAborted.")
        return 1

    # 2. Resolve the public origin. Standard :443 is required by cloud MCP
    #    clients (Gemini/Claude), so any private serve there is displaced first.
    ts: str | None = None
    displaced_serve = ""
    public_url = f"http://127.0.0.1:{LOCAL_PORT}"
    if not args.no_funnel:
        try:
            ts = find_tailscale()
            dns = detect_dns_name(ts)
        except (RuntimeError, KeyboardInterrupt) as exc:
            print(f"[ERROR] {exc}")
            return 1
        public_url = f"https://{dns}"  # no :443 suffix — standard HTTPS origin

    from pi_mcp.config import Config
    from pi_mcp.server import PiMCPServer

    config = Config(
        host="127.0.0.1",
        port=LOCAL_PORT,
        root_dir=project,
        public_url=public_url,
        auth_mode="oauth",
    )

    try:
        server = PiMCPServer(config)  # quiet=False -> tool calls logged to stdout
    except OSError as exc:
        print(f"[ERROR] Could not bind local port {LOCAL_PORT}: {exc}")
        return 1

    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    log(f"Pi-MCP listening on http://127.0.0.1:{LOCAL_PORT}/mcp (workspace: {project})")

    # 3. Telemetry block: everything needed to configure the remote MCP client.
    print_telemetry(config, public_url, project)

    # 4. Start the public Funnel in the background (config owned by tailscaled).
    funnel_started = False
    if ts:
        try:
            displaced_serve = migrate_443(ts)
        except Exception as exc:
            print(f"[ERROR] Could not free port :443 for the Funnel: {exc}")
            print("  -> Move any private serve off :443 manually, then retry.")
            server.shutdown(); server.server_close()
            return 1
        cmd = [ts, "funnel", "--bg", f"--https={FUNNEL_PORT}", "--yes", str(LOCAL_PORT)]
        log("Starting public Funnel: " + " ".join(cmd))
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
            if proc.stdout.strip():
                print(proc.stdout.strip())
            if proc.returncode == 0:
                funnel_started = True
                log(f"Public Funnel live at {public_url}/mcp")
                status = subprocess.run([ts, "funnel", "status"], capture_output=True, text=True, timeout=20)
                if status.stdout.strip():
                    print(status.stdout.strip())
            else:
                print(f"[ERROR] Funnel command failed (exit {proc.returncode}):")
                if proc.stderr.strip():
                    print(proc.stderr.strip())
                print("  -> Approve Funnel in Tailscale admin console (Access Controls), then retry.")
                print("  -> Local server is still up; you can test it locally.")
        except Exception as exc:
            print(f"[ERROR] Could not start Funnel: {exc}")

    # 5. Block until Ctrl+C, then tear everything down.
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        log("Ctrl+C received — shutting down...")
    finally:
        if funnel_started and ts:
            try:
                subprocess.run(
                    [ts, "funnel", f"--https={FUNNEL_PORT}", "off"],
                    capture_output=True, text=True, timeout=20,
                )
                log("Public Funnel removed.")
            except Exception as exc:
                log(f"WARN: could not remove Funnel: {exc}")
                log(f'  Manual cleanup: "{ts}" funnel --https={FUNNEL_PORT} off')
            restore_443(ts, displaced_serve)
        server.shutdown()
        server.server_close()
        log("Pi-MCP stopped. Goodbye.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
