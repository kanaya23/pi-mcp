@echo off
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Python 3 not found on PATH. Install from https://python.org
    pause
    exit /b 1
)
python "%~dp0launch.py" %*
