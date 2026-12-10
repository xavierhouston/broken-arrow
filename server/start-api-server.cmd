@echo off
rem Starts Nexora natively on this PC (only its database in Docker): the API server on http://127.0.0.1:8679 here,
rem after starting the AI server (llama.cpp on the GPU, :8680, through its supervisor on :8681) in the background
rem when it is not already running. Close this window or press Ctrl+C to stop the API server.
rem Needs Node.js 22.18 or later, the server built once with "npm install" and "npm run build" in
rem server\api-server (a Next.js app whose build is self-contained), and Docker Desktop for the accounts database:
rem the MySQL container of docker-compose.yml, started here when nothing listens on port 3306. Its image is
rem downloaded the first time; after that it all runs with no network connection.
rem Settings come from server\.env when there is one, as for docker compose.
rem Stop the Docker API server first (docker compose down) if it is running: both use port 8679.
cd /d "%~dp0api-server"
if not exist ".next\standalone\server.js" (
	echo The API server is not built. Run "npm install" and "npm run build" in server\api-server once.
	exit /b 1
)

rem Something already on :8679 (another copy, or the old NexoraApiServer task): say so instead of failing to listen.
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8679 -State Listen -ErrorAction SilentlyContinue) { exit 1 }"
if errorlevel 1 (
	echo Port 8679 is already in use: an API server is already running.
	echo Close its window, or if it is the NexoraApiServer scheduled task, remove it with: install-api-service.cmd uninstall
	exit /b 1
)

rem The AI server: start its supervisor (:8681) in the background unless it is already running, then wait for it to
rem listen so the API server finds it instead of starting a second one. Like the API server's own autostart, it shuts
rem down NEXORA_AI_IDLE_EXIT_SECONDS (60) after the API server stops sending heartbeats. NEXORA_AI_AUTOSTART=0
rem (in the environment or server\.env) turns this off. Log: ai-server\nexora-ai.log.
setlocal
if exist "%~dp0.env" for /f "usebackq eol=# tokens=1,* delims==" %%A in (`findstr /b /c:"NEXORA_AI_AUTOSTART=" /c:"NEXORA_AI_IDLE_EXIT_SECONDS=" "%~dp0.env"`) do if not defined %%A set "%%A=%%B"
if "%NEXORA_AI_AUTOSTART%"=="0" goto :ai_done
if not exist "%~dp0ai-server\src\supervisor.mjs" goto :ai_done
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8681 -State Listen -ErrorAction SilentlyContinue) { exit 1 }"
if errorlevel 1 (
	echo AI server: already running.
	goto :ai_done
)
if not defined NEXORA_AI_IDLE_EXIT_SECONDS set NEXORA_AI_IDLE_EXIT_SECONDS=60
set NEXORA_SUPERVISOR_IDLE_EXIT_SECONDS=%NEXORA_AI_IDLE_EXIT_SECONDS%
echo Starting the AI server in the background ^(log: ai-server\nexora-ai.log^)...
powershell -NoProfile -Command "Start-Process cmd -ArgumentList '/c node src\supervisor.mjs >> nexora-ai.log 2>&1' -WorkingDirectory '%~dp0ai-server' -WindowStyle Hidden; for ($i = 0; $i -lt 40; $i++) { if (Get-NetTCPConnection -LocalPort 8681 -State Listen -ErrorAction SilentlyContinue) { exit 0 }; Start-Sleep -Milliseconds 500 }; exit 1"
if errorlevel 1 echo The AI server's supervisor did not start within 20 s: see ai-server\nexora-ai.log.
:ai_done
endlocal

rem The accounts database: start the MySQL container unless something already listens on 3306.
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 3306 -State Listen -ErrorAction SilentlyContinue) { exit 1 }"
if not errorlevel 1 (
	echo Starting the accounts database ^(MySQL in Docker^)...
	docker compose -f "%~dp0docker-compose.yml" up -d --wait mysql
	if errorlevel 1 (
		echo Could not start MySQL. Start Docker Desktop, then try again.
		exit /b 1
	)
)

rem host.docker.internal in .env is how the API server in Docker reaches this PC; running here, that is 127.0.0.1.
rem Set here, these win over .env (node's --env-file does not replace variables that are already set).
if exist "%~dp0.env" for /f "usebackq eol=# tokens=1,* delims==" %%A in (`findstr /b /c:"NEXORA_AI_SERVER_URL=" /c:"NEXORA_AI_SUPERVISOR_URL=" "%~dp0.env"`) do if not defined %%A set "%%A=%%B"
if defined NEXORA_AI_SERVER_URL set "NEXORA_AI_SERVER_URL=%NEXORA_AI_SERVER_URL:host.docker.internal=127.0.0.1%"
if defined NEXORA_AI_SUPERVISOR_URL set "NEXORA_AI_SUPERVISOR_URL=%NEXORA_AI_SUPERVISOR_URL:host.docker.internal=127.0.0.1%"

set NODE_NO_WARNINGS=1
node --env-file-if-exists="%~dp0.env" scripts\start.mjs %*
