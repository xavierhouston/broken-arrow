@echo off
rem Installs the Nexora API server (web pages, accounts, admin console on http://127.0.0.1:8679) as a scheduled task
rem (NexoraApiServer) that starts with Windows, natively, without Docker, and starts it now.
rem Double-click it; it asks for administrator rights. Run it again after moving this folder or changing Node.js.
rem   install-api-service.cmd             install or update, and start
rem   install-api-service.cmd uninstall   stop and remove
setlocal
set "mode="
if /i "%~1"=="uninstall" set "mode=-Uninstall"

net session >nul 2>&1
if errorlevel 1 (
	echo Asking for administrator rights...
	if defined mode (
		powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList 'uninstall' -Verb RunAs"
	) else (
		powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
	)
	exit /b
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy\install-api-service.ps1" %mode%
echo.
pause
