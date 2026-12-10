@echo off
rem Installs both Nexora servers as scheduled tasks that start with Windows, and starts them now:
rem   NexoraAiServer   the AI server, through its supervisor (:8680, :8681)
rem   NexoraApiServer  the API server: web pages, accounts and the admin console (http://127.0.0.1:8679)
rem Double-click it; it asks for administrator rights once.
rem   install-services.cmd             install or update, and start
rem   install-services.cmd uninstall   stop and remove both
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

echo === AI server ===
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy\install-ai-service.ps1" %mode%
echo.
echo === API server ===
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy\install-api-service.ps1" %mode%
echo.
pause
