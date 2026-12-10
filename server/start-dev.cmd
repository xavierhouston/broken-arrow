@echo off
rem Starts the API server in development mode, for working on the web pages and the API: Next.js reloads what you
rem change in server\api-server\src as you save, and the open page updates by itself (no build, no restart).
rem Also starts what it needs when it is not running: the accounts database (MySQL in Docker) and the AI server.
rem Opens on http://127.0.0.1:8679, or on :3000 when the regular API server already has 8679.
rem Settings come from server\.env when there is one. Press Ctrl+C or close this window to stop.
setlocal
cd /d "%~dp0api-server"

where node >nul 2>&1 || (
	echo Node.js is not installed. Install Node.js 22.18 or later.
	exit /b 1
)
if not exist "node_modules\next" (
	echo Installing the API server's packages, once...
	call npm install || exit /b 1
)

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

rem Port 8679 when free; otherwise the regular API server is running there, so use 3000 next to it.
set PORT=8679
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8679 -State Listen -ErrorAction SilentlyContinue) { exit 1 }"
if errorlevel 1 (
	echo Port 8679 is in use by the regular API server: the development server uses port 3000.
	set PORT=3000
)

echo.
echo   Development server: http://127.0.0.1:%PORT%
echo   Pages: /  /login  /account  /admin
echo   Edit files in server\api-server\src and save: the page updates by itself.
echo.
rem Settings from server\.env (KEY=value lines; # starts a comment). next dev does not take node's --env-file.
if exist "%~dp0.env" for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%~dp0.env") do set "%%A=%%B"
rem host.docker.internal in .env is how the API server in Docker reaches this PC; running here, that is 127.0.0.1.
if defined NEXORA_AI_SERVER_URL set "NEXORA_AI_SERVER_URL=%NEXORA_AI_SERVER_URL:host.docker.internal=127.0.0.1%"
if defined NEXORA_AI_SUPERVISOR_URL set "NEXORA_AI_SUPERVISOR_URL=%NEXORA_AI_SUPERVISOR_URL:host.docker.internal=127.0.0.1%"
set NEXT_TELEMETRY_DISABLED=1
set NODE_NO_WARNINGS=1
node node_modules\next\dist\bin\next dev --hostname 127.0.0.1 --port %PORT%
