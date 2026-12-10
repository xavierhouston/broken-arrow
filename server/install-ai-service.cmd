@echo off
rem Installs the Nexora AI server as a scheduled task (NexoraAiServer) that starts with Windows, and starts it now.
rem The task runs the supervisor, so admins can turn the AI server on and off in the admin console.
rem Double-click it; it asks for administrator rights. Run it again after moving this folder or changing Node.js.
rem   install-ai-service.cmd             install or update, and start
rem   install-ai-service.cmd uninstall   stop and remove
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

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy\install-ai-service.ps1" %mode%
echo.
pause
