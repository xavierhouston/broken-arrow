# Runs the Nexora AI server at startup on a Windows server, as a scheduled task (NexoraAiServer).
# The task runs the supervisor (:8681), which runs the AI server (:8680), starts it again if it crashes,
# and lets admins turn it on and off in the admin console.
#
# Easiest: double-click server\install-ai-service.cmd (it asks for administrator rights).
# Or, from an elevated PowerShell in server\:
#   .\deploy\install-ai-service.ps1              install (or update) and start
#   .\deploy\install-ai-service.ps1 -Uninstall   stop and remove
#
# The task runs as the user who installs it, whether or not they are signed in, without storing a password.
# It runs as that user, not as SYSTEM, so it finds the same Node.js and LM Studio's llama.cpp (in the user's
# profile) as server\start-ai-server.cmd does.

param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$taskName = 'NexoraAiServer'

function Stop-NexoraTask {
	$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
	if (-not $task) {
		return $false
	}
	if ($task.State -eq 'Running') {
		# Ask the supervisor to stop the AI server first, so llama.cpp does not keep running.
		try { Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8681/stop -Body '{"by":"the installer"}' -TimeoutSec 60 | Out-Null } catch { }
		Stop-ScheduledTask -TaskName $taskName
	}
	return $true
}

if ($Uninstall) {
	if (Stop-NexoraTask) {
		Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
		Write-Host "$taskName removed."
	} else {
		Write-Host "$taskName is not installed."
	}
	return
}

$aiServer = (Resolve-Path (Join-Path $PSScriptRoot '..\ai-server')).Path
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
	throw 'Node.js was not found on PATH. Install Node.js 22 or later, then run this again.'
}

$replacing = Stop-NexoraTask
# The supervisor would refuse to start a second AI server: say so instead of failing quietly.
foreach ($port in 8680, 8681) {
	$listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
	if ($listener) {
		$owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
		throw "Port $port is in use by process $($listener.OwningProcess) ($($owner.CommandLine)). Close that AI server or supervisor window first, then run this again."
	}
}

$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $node -Argument 'src\supervisor.mjs' -WorkingDirectory $aiServer
# At startup, and every 5 minutes: a check that starts the supervisor again if it stopped (a running one is left alone).
$triggers = @(
	(New-ScheduledTaskTrigger -AtStartup),
	(New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5))
)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) `
	-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Highest

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Host "$taskName $(if ($replacing) { 'updated' } else { 'installed' }): it starts with Windows, as $user."
Write-Host "  node:   $node"
Write-Host "  folder: $aiServer"

# Wait for the supervisor to answer.
$status = $null
for ($i = 0; $i -lt 30 -and -not $status; $i++) {
	Start-Sleep -Seconds 1
	try { $status = Invoke-RestMethod -Uri 'http://127.0.0.1:8681/status?lines=5' -TimeoutSec 2 } catch { }
}
if ($status) {
	Write-Host "Supervisor running. AI server: $($status.state)$(if ($status.turnedOff) { " (turned off by $($status.turnedOff.by); turn it on in the admin console)" })."
	Write-Host 'Loading the model can take a few minutes. Follow it in the admin console, under Model server.'
} else {
	Write-Warning "The supervisor did not answer on http://127.0.0.1:8681 within 30 s. Check the task in Task Scheduler (Last Run Result)."
}
