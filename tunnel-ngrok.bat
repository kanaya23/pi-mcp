@echo off
setlocal
echo ============================================================
echo   Pi-MCP Free Static HTTPS via ngrok Free Static Domain
echo ============================================================
echo.
where ngrok >nul 2>nul
if errorlevel 1 (
    echo [ERROR] ngrok CLI not found.
    echo Install from https://ngrok.com/download and claim your 1 free static domain in the dashboard.
    pause
    exit /b 1
)

set /p NGROK_DOMAIN="Enter your free static ngrok domain (e.g. my-pc.ngrok-free.app): "
if "%NGROK_DOMAIN%"=="" (
    echo No domain entered. Exiting.
    pause
    exit /b 1
)

echo Exposing http://127.0.0.1:3847 at https://%NGROK_DOMAIN%/mcp ...
ngrok http --url=%NGROK_DOMAIN% 3847
pause
