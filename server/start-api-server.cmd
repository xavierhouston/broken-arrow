@echo off
rem Starts Nexora natively on this PC (only its database in Docker): the API server on http://127.0.0.1:8679 here,
rem which starts the AI server (llama.cpp on the GPU, :8680, through its supervisor on :8681) in the background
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

rem The AI server: the API server starts it in the background when it is not running (log: ai-server\nexora-ai.log).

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

set NODE_NO_WARNINGS=1
node --env-file-if-exists="%~dp0.env" scripts\start.mjs %*
