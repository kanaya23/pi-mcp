@echo off
setlocal
echo ============================================================
echo   Pi-MCP Free Static HTTPS via Tailscale Funnel
echo ============================================================
echo.
where tailscale >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Tailscale CLI not found.
    echo 1. Install Tailscale: https://tailscale.com/download
    echo 2. Sign in and enable MagicDNS + HTTPS Certificates in Tailscale Admin Console.
    echo 3. Re-run this script.
    pause
    exit /b 1
)

echo Exposing http://127.0.0.1:3847 via Tailscale Funnel...
tailscale funnel 3847
pause
