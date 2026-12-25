param(
    [Parameter(Position = 0)]
    [ValidateSet("start", "stop", "restart", "status", "logs")]
    [string]$Action = "status",
    [Parameter(Position = 1)]
    [int]$Lines = 100
)

$ErrorActionPreference = "Stop"

$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$DataDir = Join-Path $Dir "data"
$PidFile = Join-Path $DataDir "acpbot.pid"
$LogFile = Join-Path $Dir "acpbot.log"
$ErrLogFile = Join-Path $Dir "acpbot.err.log"

if (-not (Test-Path $DataDir)) {
    New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
}

function Get-RunningPid {
    if (-not (Test-Path $PidFile)) { return $null }
    $raw = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if (-not $raw -or $raw.Trim() -notmatch '^\d+$') { return $null }
    $procId = [int]$raw.Trim()
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($proc) { return $procId }
    return $null
}

function Start-AcpBot {
    $running = Get-RunningPid
    if ($running) {
        Write-Host "acpbot already running (PID $running)"
        return
    }
    $bunCmd = Get-Command bun -ErrorAction SilentlyContinue
    if (-not $bunCmd) {
        throw "bun not found on PATH. Install Bun 1.5.0+ from https://bun.sh"
    }

    # Forward proxy vars in lowercase/uppercase if set in environment
    if ($env:ALL_PROXY -and -not $env:all_proxy) { $env:all_proxy = $env:ALL_PROXY }
    if ($env:HTTP_PROXY -and -not $env:http_proxy) { $env:http_proxy = $env:HTTP_PROXY }
    if ($env:HTTPS_PROXY -and -not $env:https_proxy) { $env:https_proxy = $env:HTTPS_PROXY }
    if ($env:NO_PROXY -and -not $env:no_proxy) { $env:no_proxy = $env:NO_PROXY }

    $proc = Start-Process `
        -FilePath $bunCmd.Source `
        -ArgumentList @("run", "src/index.ts") `
        -WorkingDirectory $Dir `
        -WindowStyle Hidden `
        -RedirectStandardOutput $LogFile `
        -RedirectStandardError $ErrLogFile `
        -PassThru

    Set-Content -Path $PidFile -Value $proc.Id -NoNewline
    Write-Host "acpbot started (PID $($proc.Id))"
}

function Stop-AcpBot {
    $running = Get-RunningPid
    if (-not $running) {
        if (Test-Path $PidFile) { Remove-Item $PidFile -Force -ErrorAction SilentlyContinue }
        Write-Host "acpbot not running"
        return
    }
    Stop-Process -Id $running -ErrorAction SilentlyContinue
    for ($i = 0; $i -lt 20; $i++) {
        if (-not (Get-Process -Id $running -ErrorAction SilentlyContinue)) {
            if (Test-Path $PidFile) { Remove-Item $PidFile -Force -ErrorAction SilentlyContinue }
            Write-Host "acpbot stopped"
            return
        }
        Start-Sleep -Milliseconds 250
    }
    Stop-Process -Id $running -Force -ErrorAction SilentlyContinue
    if (Test-Path $PidFile) { Remove-Item $PidFile -Force -ErrorAction SilentlyContinue }
    Write-Host "acpbot killed"
}

switch ($Action) {
    "start" {
        Start-AcpBot
    }
    "stop" {
        Stop-AcpBot
    }
    "restart" {
        Stop-AcpBot
        Start-AcpBot
    }
    "status" {
        $running = Get-RunningPid
        if ($running) {
            Write-Host "acpbot running (PID $running)"
        } else {
            Write-Host "acpbot stopped"
            exit 1
        }
    }
    "logs" {
        if (-not (Test-Path $LogFile)) {
            Write-Host "No log file yet: $LogFile"
            exit 0
        }
        Get-Content -Path $LogFile -Tail $Lines -Wait
    }
}
