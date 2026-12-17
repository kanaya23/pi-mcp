"""Configuration and persistent local credential/token storage for Pi-MCP."""

from __future__ import annotations

import json
import os
import secrets
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class Config:
    host: str = "127.0.0.1"
    port: int = 3847
    root_dir: Path = field(default_factory=lambda: Path.cwd())
    unrestricted: bool = False
    read_only: bool = False
    auth_mode: str = "oauth"  # "oauth" | "bearer" | "none"
    public_url: str = ""  # Optional override, e.g. https://my-pc.tailnet.ts.net
    data_dir: Path = field(default_factory=lambda: Path.home() / ".pi-mcp")
    max_output_bytes: int = 40_000
    max_read_lines: int = 1000
    default_bash_timeout: int = 60
    max_image_dim: int = 1280
    jpeg_quality: int = 82

    # Loaded or generated credentials
    client_id: str = ""
    client_secret: str = ""
    admin_password: str = ""
    bearer_token: str = ""

    def __post_init__(self) -> None:
        self.root_dir = Path(self.root_dir).expanduser().resolve()
        self.data_dir = Path(self.data_dir).expanduser().resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self._load_or_init_credentials()

    @property
    def config_path(self) -> Path:
        return self.data_dir / "config.json"

    @property
    def state_path(self) -> Path:
        return self.data_dir / "oauth_state.json"

    def _load_or_init_credentials(self) -> None:
        saved: dict[str, Any] = {}
        if self.config_path.exists():
            try:
                saved = json.loads(self.config_path.read_text(encoding="utf-8"))
            except Exception:
                saved = {}

        changed = False
        self.client_id = (
            os.environ.get("PI_MCP_CLIENT_ID")
            or self.client_id
            or saved.get("client_id")
            or f"pi-mcp-{secrets.token_hex(6)}"
        )
        self.client_secret = (
            os.environ.get("PI_MCP_CLIENT_SECRET")
            or self.client_secret
            or saved.get("client_secret")
            or secrets.token_urlsafe(24)
        )
        self.admin_password = (
            os.environ.get("PI_MCP_ADMIN_PASSWORD")
            or self.admin_password
            or saved.get("admin_password")
            or secrets.token_urlsafe(12)
        )
        self.bearer_token = (
            os.environ.get("PI_MCP_BEARER_TOKEN")
            or self.bearer_token
            or saved.get("bearer_token")
            or secrets.token_urlsafe(32)
        )

        new_data = {
            "client_id": self.client_id,
            "client_secret": self.client_secret,
            "admin_password": self.admin_password,
            "bearer_token": self.bearer_token,
        }
        if saved != new_data:
            changed = True

        if changed:
            self.config_path.write_text(json.dumps(new_data, indent=2), encoding="utf-8")
            try:
                os.chmod(self.config_path, 0o600)
            except OSError:
                pass
