"""Pi.dev-inspired minimal toolset ported to MCP.

Core tools:
  - read:       Read text files (with offset/limit, binary guard & truncation) OR image files (native MCP image blocks)
  - find:       Read-only file/directory discovery by glob pattern
  - grep:       Read-only text/regex search across files
  - write:      Create or overwrite files atomically (preserving line endings & auto-creating parent directories)
  - edit:       Targeted exact-match text replacement with LF/CRLF preservation, atomic write & unified diff feedback
  - bash:       Execute shell commands (UTF-8 PowerShell/cmd/bash on Windows, bash/sh on Unix) with tree kill on timeout
  - screenshot: Capture desktop screen (DPI-aware Windows fallback + Pillow support, primary/all monitor option)
"""

from __future__ import annotations

import base64
import difflib
import fnmatch
import io
import mimetypes
import os
import platform
import re
import shutil
import signal
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from .config import Config

IMAGE_MIME_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
}

MAX_TEXT_READ_BYTES = 20 * 1024 * 1024  # 20 MB guard for text reads
MAX_GREP_FILE_BYTES = 5 * 1024 * 1024   # 5 MB per file during grep
BINARY_SNIFF_BYTES = 8192
MAX_BASH_LOGS = 20

DEFAULT_SKIP_DIRS = {
    ".git",
    "__pycache__",
    ".venv",
    "venv",
    "node_modules",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    "dist",
    "build",
}


def _is_binary_bytes(sample: bytes) -> bool:
    return b"\x00" in sample


def _detect_newline(text: str) -> str:
    crlf = text.count("\r\n")
    lf = text.count("\n") - crlf
    return "\r\n" if crlf > 0 and crlf >= lf else "\n"


def _atomic_write_text(path: Path, content: str) -> None:
    """Write UTF-8 text atomically without platform newline mangling."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent)
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            fh.write(content)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _find_windows_bash() -> str | None:
    found = shutil.which("bash")
    if found:
        return found
    for candidate in (
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files\Git\usr\bin\bash.exe",
        r"C:\Program Files (x86)\Git\bin\bash.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Programs\Git\bin\bash.exe"),
    ):
        if Path(candidate).is_file():
            return candidate
    return None


def _get_windows_env() -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("PYTHONIOENCODING", "utf-8")
    env.setdefault("PYTHONUTF8", "1")
    extra_dirs = [
        r"C:\Program Files\Git\usr\bin",
        r"C:\Program Files\Git\bin",
        r"C:\Program Files (x86)\Git\usr\bin",
        r"C:\Program Files (x86)\Git\bin",
        os.path.expandvars(r"%LOCALAPPDATA%\Programs\Git\usr\bin"),
        os.path.expandvars(r"%LOCALAPPDATA%\Programs\Git\bin"),
    ]
    cur_path = env.get("PATH", "")
    to_add = [d for d in extra_dirs if Path(d).is_dir() and d.lower() not in cur_path.lower()]
    if to_add:
        env["PATH"] = ";".join(to_add) + ";" + cur_path
    return env


def _kill_process_tree(proc: subprocess.Popen[Any]) -> None:
    if proc.poll() is not None:
        return
    if platform.system() == "Windows":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                timeout=10,
            )
        except Exception:
            pass
    else:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception:
            pass
    try:
        proc.kill()
    except Exception:
        pass


def _run_subprocess(
    cmd: list[str],
    cwd: Path,
    env: dict[str, str],
    timeout: float,
) -> subprocess.CompletedProcess[str]:
    is_win = platform.system() == "Windows"
    proc = subprocess.Popen(
        cmd,
        cwd=str(cwd),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        start_new_session=not is_win,
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
        return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)
    except subprocess.TimeoutExpired as exc:
        _kill_process_tree(proc)
        try:
            out_rem, err_rem = proc.communicate(timeout=5)
        except Exception:
            out_rem, err_rem = "", ""
        partial_out = (exc.stdout or "") if isinstance(exc.stdout, str) else ""
        partial_err = (exc.stderr or "") if isinstance(exc.stderr, str) else ""
        raise subprocess.TimeoutExpired(
            cmd,
            timeout,
            output=partial_out + (out_rem or ""),
            stderr=partial_err + (err_rem or ""),
        ) from exc


def _try_resize_image(raw_bytes: bytes, mime_type: str, max_dim: int, quality: int) -> tuple[bytes, str, str]:
    """Optionally resize/compress image using Pillow if installed, else return original bytes."""
    try:
        from PIL import Image  # type: ignore

        with Image.open(io.BytesIO(raw_bytes)) as img:
            orig_w, orig_h = img.size
            resized = False
            if max(orig_w, orig_h) > max_dim:
                img.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
                resized = True
            new_w, new_h = img.size
            buf = io.BytesIO()
            # Convert to JPEG for large opaque images/screenshots to keep MCP payloads fast
            if mime_type == "image/png" and (resized or len(raw_bytes) > 400_000):
                rgb = img.convert("RGB")
                rgb.save(buf, format="JPEG", quality=quality, optimize=True)
                return buf.getvalue(), "image/jpeg", f"{new_w}x{new_h} JPEG (from {orig_w}x{orig_h})"
            if resized:
                fmt = "JPEG" if mime_type == "image/jpeg" else "PNG"
                if fmt == "JPEG":
                    img.convert("RGB").save(buf, format="JPEG", quality=quality, optimize=True)
                else:
                    img.save(buf, format="PNG", optimize=True)
                return buf.getvalue(), mime_type, f"{new_w}x{new_h} (from {orig_w}x{orig_h})"
            return raw_bytes, mime_type, f"{orig_w}x{orig_h}"
    except Exception:
        return raw_bytes, mime_type, f"{len(raw_bytes)} bytes"


class PiToolset:
    """Implements Pi's minimal harness tools with path safety and clean output truncation."""

    def __init__(self, config: Config) -> None:
        self.config = config

    def get_system_instructions(self) -> str:
        """Compact Pi-style harness instructions (<300 tokens) plus optional AGENTS.md."""
        os_name = f"{platform.system()} {platform.release()}"
        mode = (
            "READ-ONLY (write/edit/bash disabled)"
            if self.config.read_only
            else ("UNRESTRICTED PC ACCESS" if self.config.unrestricted else f"Workspace root: {self.config.root_dir}")
        )
        base = (
            f"You are connected to Pi-MCP, a lightweight local coding & PC harness on {os_name}.\n"
            f"Access mode: {mode}.\n"
            "Tools: `read` (text files, directories, or images), `find` (glob file search), "
            "`grep` (regex/text search across files), `write` (create/overwrite files), "
            "`edit` (exact search-and-replace), `bash` (run shell commands), `screenshot` (capture screen).\n"
            "Guidelines:\n"
            "- Prefer read-only `find`, `grep`, and `read` over `bash` for inspecting directories and searching code.\n"
            "- Prefer `read` + `edit` over rewriting entire files.\n"
            "- Use `bash` for git, builds, tests, and CLI utilities.\n"
            "- Use `read` on image paths (.png/.jpg/.webp) to inspect local images, and `screenshot` to see the desktop.\n"
            "- Be concise and verify changes with `bash` or `read`."
        )
        for ctx_name in ("AGENTS.md", "CLAUDE.md"):
            ctx_file = self.config.root_dir / ctx_name
            if ctx_file.is_file():
                try:
                    snippet = ctx_file.read_text(encoding="utf-8", errors="replace")[:4000]
                    base += f"\n\nProject context ({ctx_name}):\n{snippet}"
                    break
                except OSError:
                    pass
        return base

    def list_tools(self) -> list[dict[str, Any]]:
        # Keep tool schemas & descriptions completely static across restarts so
        # MCP clients preserve per-tool permission settings cleanly.
        tools: list[dict[str, Any]] = [
            {
                "name": "read",
                "description": (
                    "Read a file or list a directory from the local machine. For text files, returns numbered lines "
                    "(supports offset/limit). For image files (.png, .jpg, .jpeg, .webp, .gif), "
                    "returns the image directly so you can view it."
                ),
                "annotations": {
                    "title": "Read File",
                    "readOnlyHint": True,
                    "destructiveHint": False,
                    "idempotentHint": True,
                    "openWorldHint": False,
                },
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": "File or directory path (relative to workspace root or absolute).",
                        },
                        "offset": {
                            "type": "integer",
                            "description": "1-based starting line number for text files (default: 1).",
                            "minimum": 1,
                        },
                        "limit": {
                            "type": "integer",
                            "description": "Maximum number of lines to read (default: 1000).",
                            "minimum": 1,
                        },
                    },
                    "required": ["path"],
                },
            },
            {
                "name": "find",
                "description": (
                    "Search for files and directories matching a glob pattern (read-only). "
                    "Skips common build and VCS folders like .git, node_modules, __pycache__, and .venv."
                ),
                "annotations": {
                    "title": "Find Files",
                    "readOnlyHint": True,
                    "destructiveHint": False,
                    "idempotentHint": True,
                    "openWorldHint": False,
                },
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "pattern": {
                            "type": "string",
                            "description": "Glob pattern matched against filename or relative path (default: '*').",
                        },
                        "path": {
                            "type": "string",
                            "description": "Optional starting directory (defaults to workspace root).",
                        },
                        "max_results": {
                            "type": "integer",
                            "description": "Maximum number of matching paths to return (default: 200, max: 1000).",
                            "minimum": 1,
                            "maximum": 1000,
                        },
                    },
                },
            },
            {
                "name": "grep",
                "description": (
                    "Search text or regular expression matches across files (read-only). "
                    "Automatically skips binary files and common VCS/build directories."
                ),
                "annotations": {
                    "title": "Search File Contents",
                    "readOnlyHint": True,
                    "destructiveHint": False,
                    "idempotentHint": True,
                    "openWorldHint": False,
                },
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "pattern": {
                            "type": "string",
                            "description": "Regular expression (or plain text) to search for.",
                        },
                        "path": {
                            "type": "string",
                            "description": "Optional file or directory to search (defaults to workspace root).",
                        },
                        "glob": {
                            "type": "string",
                            "description": "Optional filename glob filter (e.g. '*.py').",
                        },
                        "case_sensitive": {
                            "type": "boolean",
                            "description": "Whether the search is case-sensitive (default: false).",
                        },
                        "max_results": {
                            "type": "integer",
                            "description": "Maximum number of matching lines to return (default: 100, max: 500).",
                            "minimum": 1,
                            "maximum": 500,
                        },
                    },
                    "required": ["pattern"],
                },
            },
            {
                "name": "screenshot",
                "description": (
                    "Capture a screenshot of the user's desktop screen and return it as an image. "
                    "Supports capturing the primary monitor or all monitors."
                ),
                "annotations": {
                    "title": "Capture Screenshot",
                    "readOnlyHint": True,
                    "destructiveHint": False,
                    "idempotentHint": True,
                    "openWorldHint": False,
                },
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "monitor": {
                            "type": "string",
                            "enum": ["all", "primary"],
                            "description": "Which monitor(s) to capture: 'all' (default) or 'primary'.",
                        },
                        "save_path": {
                            "type": "string",
                            "description": "Optional path to save the screenshot file.",
                        },
                        "max_width": {
                            "type": "integer",
                            "description": "Optional max width/height in pixels for resizing (default: 1280).",
                            "minimum": 320,
                            "maximum": 3840,
                        },
                    },
                },
            },
        ]

        if not self.config.read_only:
            tools.extend(
                [
                    {
                        "name": "write",
                        "description": "Create a new file or overwrite an existing file with full content. Automatically creates parent directories.",
                        "annotations": {
                            "title": "Write File",
                            "readOnlyHint": False,
                            "destructiveHint": True,
                            "idempotentHint": True,
                            "openWorldHint": False,
                        },
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "path": {
                                    "type": "string",
                                    "description": "File path (relative to workspace root or absolute).",
                                },
                                "content": {
                                    "type": "string",
                                    "description": "Full text content to write to the file.",
                                },
                            },
                            "required": ["path", "content"],
                        },
                    },
                    {
                        "name": "edit",
                        "description": (
                            "Make a surgical edit to an existing file by replacing an exact text block "
                            "(`oldText`) with `newText`. Fails if `oldText` is not found or matches multiple locations."
                        ),
                        "annotations": {
                            "title": "Edit File",
                            "readOnlyHint": False,
                            "destructiveHint": True,
                            "idempotentHint": False,
                            "openWorldHint": False,
                        },
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "path": {
                                    "type": "string",
                                    "description": "File path to edit.",
                                },
                                "oldText": {
                                    "type": "string",
                                    "description": "Exact text to find and replace (must match uniquely).",
                                },
                                "newText": {
                                    "type": "string",
                                    "description": "Replacement text.",
                                },
                            },
                            "required": ["path", "oldText", "newText"],
                        },
                    },
                    {
                        "name": "bash",
                        "description": (
                            "Execute a shell command on the local PC (uses PowerShell on Windows, "
                            "bash/sh on Linux/macOS) and return stdout, stderr, and exit code."
                        ),
                        "annotations": {
                            "title": "Run Shell Command",
                            "readOnlyHint": False,
                            "destructiveHint": True,
                            "idempotentHint": False,
                            "openWorldHint": True,
                        },
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "command": {
                                    "type": "string",
                                    "description": "Shell command to execute.",
                                },
                                "cwd": {
                                    "type": "string",
                                    "description": "Optional working directory (defaults to workspace root).",
                                },
                                "timeout": {
                                    "type": "integer",
                                    "description": "Timeout in seconds (default: 60, max: 300).",
                                    "minimum": 1,
                                    "maximum": 300,
                                },
                            },
                            "required": ["command"],
                        },
                    },
                ]
            )
        return tools

    def _resolve_path(self, raw_path: str) -> Path:
        p = Path(raw_path).expanduser()
        if not p.is_absolute():
            p = self.config.root_dir / p
        resolved = p.resolve()
        if not self.config.unrestricted:
            try:
                resolved.relative_to(self.config.root_dir)
            except ValueError as exc:
                raise PermissionError(
                    f"Path '{resolved}' is outside workspace root '{self.config.root_dir}'. "
                    "Restart Pi-MCP with --unrestricted to allow full-PC access."
                ) from exc
        return resolved

    def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        try:
            if name == "read":
                return self._tool_read(arguments)
            if name == "find":
                return self._tool_find(arguments)
            if name == "grep":
                return self._tool_grep(arguments)
            if name == "write":
                self._require_writable()
                return self._tool_write(arguments)
            if name == "edit":
                self._require_writable()
                return self._tool_edit(arguments)
            if name == "bash":
                self._require_writable()
                return self._tool_bash(arguments)
            if name == "screenshot":
                return self._tool_screenshot(arguments)
            return {
                "isError": True,
                "content": [{"type": "text", "text": f"Unknown tool: {name}"}],
            }
        except Exception as exc:
            return {
                "isError": True,
                "content": [{"type": "text", "text": f"Error in `{name}`: {exc}"}],
            }

    def _require_writable(self) -> None:
        if self.config.read_only:
            raise PermissionError("Pi-MCP is running in --read-only mode.")

    def _tool_read(self, args: dict[str, Any]) -> dict[str, Any]:
        path = self._resolve_path(str(args["path"]))
        if not path.exists():
            raise FileNotFoundError(f"File not found: {path}")
        if path.is_dir():
            entries = sorted(
                (f"{e.name}/" if e.is_dir() else e.name) for e in path.iterdir()
            )
            listing = "\n".join(entries[:500])
            more = f"\n... ({len(entries) - 500} more)" if len(entries) > 500 else ""
            return {
                "content": [
                    {"type": "text", "text": f"Directory listing for {path}:\n{listing}{more}"}
                ]
            }

        ext = path.suffix.lower()
        mime = IMAGE_MIME_TYPES.get(ext) or mimetypes.guess_type(str(path))[0] or ""
        if ext in IMAGE_MIME_TYPES or mime.startswith("image/"):
            raw = path.read_bytes()
            data, out_mime, info = _try_resize_image(
                raw, mime or "image/png", self.config.max_image_dim, self.config.jpeg_quality
            )
            return {
                "content": [
                    {"type": "text", "text": f"Image file: {path} ({info})"},
                    {
                        "type": "image",
                        "data": base64.b64encode(data).decode("ascii"),
                        "mimeType": out_mime,
                    },
                ]
            }

        file_size = path.stat().st_size
        with open(path, "rb") as fh:
            sample = fh.read(BINARY_SNIFF_BYTES)
        if _is_binary_bytes(sample):
            return {
                "content": [
                    {
                        "type": "text",
                        "text": (
                            f"Binary file skipped: {path} ({file_size:,} bytes, "
                            f"type: {mime or 'application/octet-stream'}). "
                            "Use a dedicated CLI tool via `bash` if you need to inspect binary contents."
                        ),
                    }
                ]
            }
        if file_size > MAX_TEXT_READ_BYTES:
            return {
                "isError": True,
                "content": [
                    {
                        "type": "text",
                        "text": (
                            f"File too large to read directly: {path} ({file_size:,} bytes, "
                            f"limit: {MAX_TEXT_READ_BYTES:,} bytes). Use `grep` or `bash` to inspect slices."
                        ),
                    }
                ],
            }

        offset = max(1, int(args.get("offset") or 1))
        limit = max(1, int(args.get("limit") or self.config.max_read_lines))
        with open(path, "r", encoding="utf-8", errors="replace", newline="") as fh:
            text = fh.read()
        lines = text.splitlines()
        total = len(lines)
        start_idx = offset - 1
        end_idx = min(total, start_idx + limit)
        selected = lines[start_idx:end_idx]

        numbered = [f"{start_idx + i + 1}: {line}" for i, line in enumerate(selected)]
        body = "\n".join(numbered)

        truncated = False
        if len(body.encode("utf-8")) > self.config.max_output_bytes:
            body = body.encode("utf-8")[: self.config.max_output_bytes].decode("utf-8", errors="ignore")
            truncated = True

        footer = ""
        if end_idx < total or truncated:
            footer = (
                f"\n\n[Showing lines {offset}-{end_idx} of {total}. "
                f"Use offset={end_idx + 1} to continue reading.]"
            )
        return {"content": [{"type": "text", "text": f"{body}{footer}"}]}

    def _tool_find(self, args: dict[str, Any]) -> dict[str, Any]:
        base = self._resolve_path(str(args["path"])) if args.get("path") else self.config.root_dir
        if not base.exists():
            raise FileNotFoundError(f"Path not found: {base}")
        if not base.is_dir():
            raise NotADirectoryError(f"Not a directory: {base}")

        pattern = str(args.get("pattern") or "*")
        max_results = min(1000, max(1, int(args.get("max_results") or 200)))
        case_fold = platform.system() == "Windows"
        pat_cmp = pattern.lower() if case_fold else pattern

        matches: list[str] = []
        truncated = False
        for root, dirs, files in os.walk(base):
            dirs[:] = sorted(d for d in dirs if d not in DEFAULT_SKIP_DIRS)
            root_path = Path(root)
            for name in sorted(files):
                full = root_path / name
                rel = full.relative_to(base).as_posix()
                name_cmp = name.lower() if case_fold else name
                rel_cmp = rel.lower() if case_fold else rel
                if fnmatch.fnmatchcase(name_cmp, pat_cmp) or fnmatch.fnmatchcase(rel_cmp, pat_cmp):
                    matches.append(rel)
                    if len(matches) >= max_results:
                        truncated = True
                        break
            if truncated:
                break

        if not matches:
            return {"content": [{"type": "text", "text": f"No files matching '{pattern}' in {base}."}]}

        body = "\n".join(matches)
        note = f"\n\n[Stopped at {max_results} matches; narrow `pattern` or `path` for more.]" if truncated else ""
        return {"content": [{"type": "text", "text": f"Matches in {base} ({len(matches)}):\n{body}{note}"}]}

    def _tool_grep(self, args: dict[str, Any]) -> dict[str, Any]:
        raw_pattern = str(args["pattern"])
        if not raw_pattern:
            raise ValueError("`pattern` must not be empty.")
        flags = 0 if args.get("case_sensitive") else re.IGNORECASE
        try:
            regex = re.compile(raw_pattern, flags)
        except re.error as exc:
            raise ValueError(f"Invalid regular expression: {exc}") from exc

        target = self._resolve_path(str(args["path"])) if args.get("path") else self.config.root_dir
        if not target.exists():
            raise FileNotFoundError(f"Path not found: {target}")

        file_glob = str(args.get("glob") or "")
        max_results = min(500, max(1, int(args.get("max_results") or 100)))
        case_fold = platform.system() == "Windows"
        glob_cmp = file_glob.lower() if case_fold else file_glob

        def iter_files() -> list[Path]:
            if target.is_file():
                return [target]
            found: list[Path] = []
            for root, dirs, files in os.walk(target):
                dirs[:] = sorted(d for d in dirs if d not in DEFAULT_SKIP_DIRS)
                root_path = Path(root)
                for fname in sorted(files):
                    if file_glob:
                        cmp_name = fname.lower() if case_fold else fname
                        if not fnmatch.fnmatchcase(cmp_name, glob_cmp):
                            continue
                    found.append(root_path / fname)
            return found

        hits: list[str] = []
        truncated = False
        base_for_rel = target.parent if target.is_file() else target

        for fpath in iter_files():
            try:
                if fpath.stat().st_size > MAX_GREP_FILE_BYTES:
                    continue
                with open(fpath, "rb") as fh:
                    if _is_binary_bytes(fh.read(BINARY_SNIFF_BYTES)):
                        continue
                rel = fpath.relative_to(base_for_rel).as_posix()
                with open(fpath, "r", encoding="utf-8", errors="replace", newline="") as fh:
                    for lineno, line in enumerate(fh, start=1):
                        if regex.search(line):
                            clean = line.rstrip("\r\n")
                            if len(clean) > 300:
                                clean = clean[:297] + "..."
                            hits.append(f"{rel}:{lineno}: {clean}")
                            if len(hits) >= max_results:
                                truncated = True
                                break
            except OSError:
                continue
            if truncated:
                break

        if not hits:
            return {"content": [{"type": "text", "text": f"No matches for /{raw_pattern}/ in {target}."}]}

        body = "\n".join(hits)
        if len(body.encode("utf-8")) > self.config.max_output_bytes:
            body = body.encode("utf-8")[: self.config.max_output_bytes].decode("utf-8", errors="ignore")
            truncated = True
        note = f"\n\n[Truncated at {len(hits)} matches.]" if truncated else ""
        return {"content": [{"type": "text", "text": f"{body}{note}"}]}

    def _tool_write(self, args: dict[str, Any]) -> dict[str, Any]:
        path = self._resolve_path(str(args["path"]))
        content = str(args["content"])

        # Preserve CRLF if overwriting an existing CRLF file with LF-only content
        if path.is_file() and "\r\n" not in content and "\n" in content:
            try:
                with open(path, "r", encoding="utf-8", errors="replace", newline="") as fh:
                    existing_sample = fh.read(BINARY_SNIFF_BYTES)
                if _detect_newline(existing_sample) == "\r\n":
                    content = content.replace("\n", "\r\n")
            except OSError:
                pass

        _atomic_write_text(path, content)
        line_count = content.count("\n") + (1 if content else 0)
        return {
            "content": [
                {
                    "type": "text",
                    "text": f"Wrote {len(content.encode('utf-8'))} bytes ({line_count} lines) to {path}",
                }
            ]
        }

    def _tool_edit(self, args: dict[str, Any]) -> dict[str, Any]:
        path = self._resolve_path(str(args["path"]))
        if not path.is_file():
            raise FileNotFoundError(f"File not found: {path}")
        old_text = str(args["oldText"])
        new_text = str(args["newText"])
        if not old_text:
            raise ValueError("`oldText` must not be empty.")

        with open(path, "r", encoding="utf-8", newline="") as fh:
            original = fh.read()

        file_nl = _detect_newline(original)
        match_old = old_text
        match_new = new_text

        count = original.count(match_old)
        if count == 0 and file_nl == "\r\n" and "\r\n" not in old_text and "\n" in old_text:
            # Allow LF-formatted oldText/newText to cleanly edit CRLF files while preserving CRLF
            candidate_old = old_text.replace("\n", "\r\n")
            count = original.count(candidate_old)
            if count > 0:
                match_old = candidate_old
                match_new = new_text.replace("\r\n", "\n").replace("\n", "\r\n")

        if count == 0:
            raise ValueError(
                f"`oldText` not found in {path}. Read the file first and match exact whitespace."
            )
        if count > 1:
            raise ValueError(
                f"`oldText` matched {count} times in {path}. Provide more surrounding context so it matches uniquely."
            )

        updated = original.replace(match_old, match_new, 1)
        _atomic_write_text(path, updated)

        diff = "".join(
            difflib.unified_diff(
                original.splitlines(keepends=True),
                updated.splitlines(keepends=True),
                fromfile=f"a/{path.name}",
                tofile=f"b/{path.name}",
                n=2,
            )
        )
        if len(diff) > 8000:
            diff = diff[:8000] + "\n... [diff truncated]"
        return {
            "content": [{"type": "text", "text": f"Edited {path}:\n```diff\n{diff}\n```"}]
        }

    def _save_truncated_log(self, combined: str) -> Path:
        log_dir = self.config.data_dir / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        # Prune oldest logs beyond MAX_BASH_LOGS
        existing = sorted(log_dir.glob("pi_mcp_bash_*.log"), key=lambda p: p.stat().st_mtime)
        for old in existing[: max(0, len(existing) - MAX_BASH_LOGS + 1)]:
            try:
                old.unlink()
            except OSError:
                pass
        stamp = time.strftime("%Y%m%d_%H%M%S")
        log_path = log_dir / f"pi_mcp_bash_{stamp}_{os.getpid()}.log"
        _atomic_write_text(log_path, combined)
        return log_path

    def _tool_bash(self, args: dict[str, Any]) -> dict[str, Any]:
        command = str(args["command"])
        cwd = self._resolve_path(str(args["cwd"])) if args.get("cwd") else self.config.root_dir
        if not cwd.is_dir():
            raise NotADirectoryError(f"Working directory not found: {cwd}")
        timeout = min(300, max(1, int(args.get("timeout") or self.config.default_bash_timeout)))

        is_win = platform.system() == "Windows"
        run_env = _get_windows_env() if is_win else os.environ.copy()

        if is_win:
            pwsh = shutil.which("pwsh")
            ps_utf8 = (
                "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); "
                "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
                "$OutputEncoding = [Console]::OutputEncoding; "
            )
            shell_cmd = [pwsh or "powershell", "-NoProfile", "-NonInteractive", "-Command", ps_utf8 + command]
        else:
            bash_bin = shutil.which("bash") or "/bin/sh"
            shell_cmd = [bash_bin, "-c", command]

        started = time.monotonic()
        try:
            proc = _run_subprocess(shell_cmd, cwd=cwd, env=run_env, timeout=timeout)

            # Windows compatibility fallback:
            # Windows PowerShell 5.1 rejects standard shell chaining (&&, ||) with:
            #   "The token '&&' is not a valid statement separator" or
            #   "The token '||' is not a valid statement separator"
            # It also fails on "ls -la" because PowerShell aliases ls to Get-ChildItem.
            if is_win and proc.returncode != 0:
                is_statement_sep_err = "is not a valid statement separator" in proc.stderr
                is_param_bind_err = (
                    "ParameterBindingException" in proc.stderr
                    or "NamedParameterNotFound" in proc.stderr
                )
                if is_statement_sep_err or is_param_bind_err:
                    rem_timeout = max(1.0, timeout - (time.monotonic() - started))
                    fallback_proc = None

                    # 1. Try cmd.exe /c (supports && and || natively, dir /b, etc.)
                    try:
                        cmd_proc = _run_subprocess(
                            ["cmd.exe", "/c", command],
                            cwd=cwd,
                            env=run_env,
                            timeout=rem_timeout,
                        )
                        if cmd_proc.returncode == 0:
                            fallback_proc = cmd_proc
                    except Exception:
                        pass

                    # 2. If cmd didn't succeed or for parameter errors (e.g. ls -la), try Git bash
                    if fallback_proc is None:
                        bash_exe = _find_windows_bash()
                        if bash_exe:
                            try:
                                rem_timeout = max(1.0, timeout - (time.monotonic() - started))
                                b_proc = _run_subprocess(
                                    [bash_exe, "-c", command],
                                    cwd=cwd,
                                    env=run_env,
                                    timeout=rem_timeout,
                                )
                                if b_proc.returncode == 0 or fallback_proc is None:
                                    fallback_proc = b_proc
                            except Exception:
                                pass

                    if fallback_proc is not None:
                        proc = fallback_proc

            elapsed = time.monotonic() - started
            combined = ""
            if proc.stdout:
                combined += proc.stdout
            if proc.stderr:
                if combined and not combined.endswith("\n"):
                    combined += "\n"
                combined += proc.stderr

            out_bytes = combined.encode("utf-8")
            note = ""
            if len(out_bytes) > self.config.max_output_bytes:
                log_path = self._save_truncated_log(combined)
                # Pi-style tail truncation so the latest errors/results stay visible
                tail = out_bytes[-self.config.max_output_bytes :].decode("utf-8", errors="ignore")
                combined = tail
                note = f"\n[Output truncated to last {self.config.max_output_bytes} bytes. Full log saved to: {log_path}]"

            header = f"exit_code={proc.returncode} ({elapsed:.2f}s) cwd={cwd}"
            result_text = f"{header}\n{combined}{note}".strip()
            return {
                "isError": proc.returncode != 0,
                "content": [{"type": "text", "text": result_text}],
            }
        except subprocess.TimeoutExpired as exc:
            return {
                "isError": True,
                "content": [
                    {
                        "type": "text",
                        "text": f"Command timed out after {timeout}s.\nPartial stdout:\n{exc.stdout or ''}\nPartial stderr:\n{exc.stderr or ''}",
                    }
                ],
            }

    def _tool_screenshot(self, args: dict[str, Any]) -> dict[str, Any]:
        max_dim = int(args.get("max_width") or self.config.max_image_dim)
        monitor = str(args.get("monitor") or "all").lower()
        if monitor not in ("all", "primary"):
            monitor = "all"
        raw_bytes, mime_type = self._capture_screen_bytes(max_dim, monitor=monitor)
        data, out_mime, info = _try_resize_image(
            raw_bytes, mime_type, max_dim, self.config.jpeg_quality
        )

        saved_msg = ""
        if args.get("save_path"):
            save_path = self._resolve_path(str(args["save_path"]))
            save_path.parent.mkdir(parents=True, exist_ok=True)
            save_path.write_bytes(data)
            saved_msg = f" (saved to {save_path})"

        return {
            "content": [
                {"type": "text", "text": f"Screenshot captured ({info}, monitor={monitor}){saved_msg}."},
                {
                    "type": "image",
                    "data": base64.b64encode(data).decode("ascii"),
                    "mimeType": out_mime,
                },
            ]
        }

    def _capture_screen_bytes(self, max_dim: int, monitor: str = "all") -> tuple[bytes, str]:
        # 1. Try Pillow ImageGrab (works natively on Windows & macOS, and X11 on Linux)
        try:
            from PIL import ImageGrab  # type: ignore

            if platform.system() == "Windows":
                img = ImageGrab.grab(all_screens=(monitor == "all"))
            else:
                img = ImageGrab.grab()
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            return buf.getvalue(), "image/png"
        except Exception:
            pass

        system = platform.system()
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tmp:
            tmp_path = tmp.name

        try:
            if system == "Windows":
                # DPI-aware zero-dependency native Windows capture via .NET System.Drawing
                bounds_expr = (
                    "[System.Windows.Forms.SystemInformation]::VirtualScreen"
                    if monitor == "all"
                    else "[System.Windows.Forms.Screen]::PrimaryScreen.Bounds"
                )
                ps_script = (
                    "Add-Type -TypeDefinition 'using System.Runtime.InteropServices; "
                    "public class PiDpi { [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); }'; "
                    "[PiDpi]::SetProcessDPIAware() | Out-Null; "
                    "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; "
                    f"$b = {bounds_expr}; "
                    "$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height); "
                    "$g = [System.Drawing.Graphics]::FromImage($bmp); "
                    "$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size); "
                    f"$bmp.Save('{tmp_path}', [System.Drawing.Imaging.ImageFormat]::Png); "
                    "$g.Dispose(); $bmp.Dispose();"
                )
                subprocess.run(
                    ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_script],
                    check=True,
                    capture_output=True,
                    timeout=15,
                )
                return Path(tmp_path).read_bytes(), "image/png"

            if system == "Darwin":
                subprocess.run(["screencapture", "-x", tmp_path], check=True, timeout=15)
                return Path(tmp_path).read_bytes(), "image/png"

            # Linux fallbacks
            for cmd in (
                ["grim", tmp_path],
                ["scrot", tmp_path],
                ["gnome-screenshot", "-f", tmp_path],
                ["import", "-window", "root", tmp_path],
            ):
                if shutil.which(cmd[0]):
                    subprocess.run(cmd, check=True, capture_output=True, timeout=15)
                    return Path(tmp_path).read_bytes(), "image/png"

            raise RuntimeError(
                "No screenshot backend available. Install Pillow (`pip install pillow`) "
                "or a system screenshot tool (grim/scrot on Linux)."
            )
        finally:
            try:
                os.remove(tmp_path)
            except OSError:
                pass
