@echo off
setlocal
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Python 3 is not installed or not in PATH.
    echo Download Python 3.10+ from https://www.python.org/downloads/
    pause
    exit /b 1
)

echo Starting Pi-MCP Server...
echo Tip: Pass --unrestricted for full-PC file access, or --read-only for safe mode.
python pi_mcp.py %*
pause
