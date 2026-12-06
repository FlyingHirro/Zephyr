@echo off
rem Double-click to launch Zephyr.
rem Rebuilds the release binary first so it includes your latest changes
rem (takes a few seconds when nothing changed), then opens the app.

cd /d "%~dp0src-tauri"

echo Building Zephyr...
cargo tauri build --no-bundle
if errorlevel 1 (
    echo.
    echo Build failed - see the errors above.
    pause
    exit /b 1
)

start "" "%~dp0src-tauri\target\release\zephyr.exe"
