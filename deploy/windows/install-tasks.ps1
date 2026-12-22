[CmdletBinding()]
param(
    [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path,
    [string]$NodePath = (Get-Command node).Source,
    [string]$RunAsUser = "$env:USERDOMAIN\$env:USERNAME",
    [switch]$IncludeClient
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path (Join-Path $RepoRoot "server\dist\index.js"))) {
    throw "Build output not found. Run 'npm ci' and 'npm run build' from $RepoRoot first."
}

$targets = @(
    @{
        Name = "SteamMatrixServer"
        Script = Join-Path $RepoRoot "server\dist\index.js"
        WorkDir = Join-Path $RepoRoot "server"
        Description = "Steam Matrix Rich Presence server (Matrix bot + presence API)"
    }
)

if ($IncludeClient) {
    if (-not (Test-Path (Join-Path $RepoRoot "client\dist\index.js"))) {
        throw "Client build output not found. Run 'npm ci' and 'npm run build' from $RepoRoot first."
    }
    $targets += @{
        Name = "SteamMatrixClient"
        Script = Join-Path $RepoRoot "client\dist\index.js"
        WorkDir = Join-Path $RepoRoot "client"
        Description = "Steam Matrix Rich Presence local process watcher"
    }
}

foreach ($target in $targets) {
    $action = New-ScheduledTaskAction -Execute $NodePath -Argument "`"$($target.Script)`"" -WorkingDirectory $target.WorkDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $RunAsUser
    $principal = New-ScheduledTaskPrincipal -UserId $RunAsUser -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 10 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -MultipleInstances IgnoreNew

    Register-ScheduledTask `
        -TaskName $target.Name `
        -Action $action `
        -Trigger $trigger `
        -Principal $principal `
        -Settings $settings `
        -Description $target.Description `
        -Force | Out-Null

    Write-Host "Registered scheduled task $($target.Name) for $RunAsUser"
}
