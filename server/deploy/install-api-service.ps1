# Runs the Nexora API server (accounts, the web pages and the admin console, on :8679) at startup on Windows,
# natively, without Docker, as a scheduled task (NexoraApiServer).
#
# Easiest: double-click server\install-api-service.cmd (it asks for administrator rights).
# Or, from an elevated PowerShell in server\:
#   .\deploy\install-api-service.ps1              install (or update) and start
#   .\deploy\install-api-service.ps1 -Uninstall   stop and remove
#
# Settings come from server\.env when there is one (the same file docker compose reads); otherwise the defaults:
# 127.0.0.1:8679, the AI server at 127.0.0.1:8680 and its supervisor at :8681. Accounts are kept in
# server\api-server\data\nexora.db. The task runs as the user who installs it, whether or not they are signed in,
# without storing a password. If the server stops, the task starts it again within 5 minutes.

param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$taskName = 'NexoraApiServer'
$port = 8679

if ($Uninstall) {
	if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
		Stop-ScheduledTask -TaskName $taskName
		Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
		Write-Host "$taskName removed."
	} else {
		Write-Host "$taskName is not installed."
	}
	# Stopping the task can leave its node process running and holding the port: stop that too.
	foreach ($owner in @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)) {
		$proc = Get-Process -Id $owner -ErrorAction SilentlyContinue
		if ($proc -and $proc.ProcessName -eq 'node') {
			Stop-Process -Id $owner -Force
			Write-Host "Stopped the API server still running on port $port (process $owner)."
		}
	}
	return
}

$serverDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$apiServer = Join-Path $serverDir 'api-server'
$envFile = Join-Path $serverDir '.env'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
	throw 'Node.js was not found on PATH. Install Node.js 22.18 or later, then run this again.'
}
$version = [version]((& $node --version).TrimStart('v'))
if ($version -lt [version]'22.18.0') {
	throw "Node.js $version is too old: the API server needs 22.18 or later."
}
if (-not (Test-Path (Join-Path $apiServer '.next\standalone\server.js'))) {
	throw 'The API server is not built. Run "npm install" and "npm run build" in server\api-server, then run this again.'
}
if ((Test-Path $envFile) -and (Select-String -Path $envFile -Pattern '^\s*NEXORA_AI_(SERVER|SUPERVISOR)_URL\s*=.*host\.docker\.internal' -Quiet)) {
	Write-Warning ".env sets NEXORA_AI_SERVER_URL or NEXORA_AI_SUPERVISOR_URL to host.docker.internal, which is for the API server in Docker. Outside Docker, remove those lines (the defaults use 127.0.0.1)."
}

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
	Stop-ScheduledTask -TaskName $taskName
	Start-Sleep -Seconds 1
}
$listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($listener) {
	$owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
	$what = if ($owner) { "$($owner.Name): $($owner.CommandLine)" } else { 'probably Docker' }
	throw "Port $port is in use by process $($listener.OwningProcess) ($what). If it is the API server in Docker, stop it first with: docker compose down   (in server\). Then run this again."
}

$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
# --env-file-if-exists: the same .env as docker compose, when there is one.
$arguments = "--no-warnings --env-file-if-exists=`"$envFile`" scripts\start.mjs"
$action = New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $apiServer
# At startup, and every 5 minutes: a check that starts the server again if it stopped (a running one is left alone).
$triggers = @(
	(New-ScheduledTaskTrigger -AtStartup),
	(New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5))
)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
	-RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Highest

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Host "$taskName $(if ($existing) { 'updated' } else { 'installed' }): it starts with Windows, as $user."
Write-Host "  node:     $node"
Write-Host "  folder:   $apiServer"
Write-Host "  accounts: $(Join-Path $apiServer 'data\nexora.db')"
Write-Host "  settings: $(if (Test-Path $envFile) { $envFile } else { 'defaults (no server\.env)' })"

$health = $null
for ($i = 0; $i -lt 20 -and -not $health; $i++) {
	Start-Sleep -Seconds 1
	try {
		$health = Invoke-WebRequest -Uri "http://127.0.0.1:$port/health" -UseBasicParsing -TimeoutSec 2
	} catch [System.Net.WebException] {
		if ($_.Exception.Response) { $health = $_.Exception.Response } # 503 while the AI server is down: still running.
	} catch { }
}
if ($health) {
	Write-Host "API server running: http://127.0.0.1:$port   (admin console: http://127.0.0.1:$port/admin)"
} else {
	Write-Warning "The API server did not answer on http://127.0.0.1:$port within 20 s. Check the task in Task Scheduler (Last Run Result), or run server\start-api-server.cmd to see its output."
}
