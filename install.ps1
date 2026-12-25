param(
    [string]$Dir = $(if ($env:ACPBOT_DIR) { $env:ACPBOT_DIR } else { Join-Path $HOME "acpbot" }),
    [switch]$Start,
    [switch]$Yes,
    [switch]$Help
)

$ErrorActionPreference = "Stop"

if ($Help) {
    @"
acpbot installer (Windows PowerShell)

Usage:
  install.ps1 [-Dir <path>] [-Start] [-Yes]

Options:
  -Dir <path>  Target directory when cloning (default: ~\acpbot)
  -Start       Start .\acpbot.ps1 daemon after setup
  -Yes         Skip interactive prompts (auto-install Bun if missing)
  -Help        Show this help
"@
    exit 0
}

$RepoUrl = if ($env:ACPBOT_REPO_URL) { $env:ACPBOT_REPO_URL } else { "https://github.com/AhooraZen/acpbot.git" }

function Write-Step([string]$Num, [string]$Text) {
    Write-Host "[$Num] " -ForegroundColor Cyan -NoNewline
    Write-Host $Text -ForegroundColor White
}
function Write-Ok([string]$Text)   { Write-Host "  [OK] $Text" -ForegroundColor Green }
function Write-Warn([string]$Text) { Write-Host "  [!]  $Text" -ForegroundColor Yellow }
function Set-EnvKey([string]$Key, [string]$Value) {
    $lines = if (Test-Path ".env") { @(Get-Content ".env") } else { @() }
    $found = $false
    $out = foreach ($line in $lines) {
        if ($line.StartsWith("$Key=")) {
            $found = $true
            "$Key=$Value"
        } else {
            $line
        }
    }
    if (-not $found) { $out += "$Key=$Value" }
    Set-Content ".env" -Value ($out -join "`n") -NoNewline
    Add-Content ".env" "`n"
}

Write-Host ""
Write-Host "acpbot installer" -ForegroundColor White
Write-Host "Google Antigravity CLI -> Telegram Bot API 10.4 (MCP auto-attached per session)" -ForegroundColor DarkGray
Write-Host ""

# [1/5] Runtime check (Bun >= 1.5)
Write-Step "1/5" "Checking runtime..."
if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
    $installBun = if ($Yes) { "y" } else { Read-Host "  Bun not found. Install from https://bun.sh/install.ps1? [Y/n]" }
    if ($installBun -eq "" -or $installBun -match '^[Yy]$') {
        Invoke-RestMethod https://bun.sh/install.ps1 | Invoke-Expression
        $env:PATH = "$HOME\.bun\bin;$env:PATH"
    } else {
        throw "Cancelled. Install Bun 1.5.0+ and re-run."
    }
}

$bunVer = (& bun --version).Trim()
$parts = $bunVer -split '\.'
if ([int]$parts[0] -lt 1 -or ([int]$parts[0] -eq 1 -and [int]$parts[1] -lt 5)) {
    throw "Bun $bunVer is too old; need 1.5.0+ (run: bun upgrade)"
}
Write-Ok "Bun $bunVer"

$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
if ($agyCmd) {
    Write-Ok "agy found ($($agyCmd.Source))"
} else {
    Write-Warn "agy CLI not on PATH -- install & sign in before starting (or set AGY_BIN in .env)"
}

# [2/5] Repo setup
Write-Step "2/5" "Preparing repository..."
if ((Test-Path "package.json") -and (Test-Path "src/index.ts")) {
    $TargetDir = (Get-Location).Path
    Write-Ok "Using existing checkout: $TargetDir"
} elseif (Test-Path (Join-Path $Dir ".git")) {
    $TargetDir = (Resolve-Path $Dir).Path
    Write-Ok "Updating $TargetDir..."
    git -C $TargetDir pull --ff-only
    if ($LASTEXITCODE -ne 0) { Write-Warn "Could not fast-forward; keeping local state" }
} else {
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
        throw "git is required to clone $RepoUrl"
    }
    $parent = Split-Path -Parent $Dir
    if ($parent -and -not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    git clone --depth 1 $RepoUrl $Dir
    $TargetDir = (Resolve-Path $Dir).Path
    Write-Ok "Cloned to $TargetDir"
}

# [3/5] Dependencies
Write-Step "3/5" "Installing dependencies..."
Set-Location $TargetDir
bun install --frozen-lockfile 2>$null
if ($LASTEXITCODE -ne 0) { bun install }
Write-Ok "Dependencies installed"

# [4/5] Environment config
Write-Step "4/5" "Configuring .env..."
if (-not (Test-Path ".env")) {
    Copy-Item ".env.example" ".env"
    Write-Ok "Created .env from .env.example"
} else {
    Write-Ok "Existing .env preserved"
}

if (-not $Yes) {
    $curToken = (Select-String -Path ".env" -Pattern '^TELEGRAM_BOT_TOKEN=(.*)$' | Select-Object -First 1).Matches.Groups[1].Value
    if (-not $curToken -or $curToken -like 'your_*') {
        while ($true) {
            $val = Read-Host "  TELEGRAM_BOT_TOKEN (@BotFather, blank to skip)"
            if (-not $val) { break }
            if ($val -match '^[0-9]+:[A-Za-z0-9_-]{20,}$') {
                Set-EnvKey "TELEGRAM_BOT_TOKEN" $val
                Write-Ok "Saved TELEGRAM_BOT_TOKEN"
                break
            }
            Write-Warn "Invalid format (expected 123456:ABC...)"
        }
    }

    $curUsers = (Select-String -Path ".env" -Pattern '^ALLOWED_USER_IDS=(.*)$' | Select-Object -First 1).Matches.Groups[1].Value
    if (-not $curUsers -or $curUsers -like '123456*') {
        while ($true) {
            $val = (Read-Host "  ALLOWED_USER_IDS (numeric, comma-separated, blank to skip)") -replace '\s+', ''
            if (-not $val) { break }
            if ($val -match '^[0-9]+(,[0-9]+)*$') {
                Set-EnvKey "ALLOWED_USER_IDS" $val
                Write-Ok "Saved ALLOWED_USER_IDS"
                break
            }
            Write-Warn "Invalid format (expected e.g. 123456789 or 123,456)"
        }
    }
}

# [5/5] Launch or summary
Write-Step "5/5" "Finishing up..."
Write-Ok "Internal MCP bridge auto-starts on every ACP session (no extra config)"

if ($Start) {
    & (Join-Path $TargetDir "acpbot.ps1") start
    & (Join-Path $TargetDir "acpbot.ps1") status
} elseif (-not $Yes) {
    $startNow = Read-Host "  Start daemon now? [y/N]"
    if ($startNow -match '^[Yy]$') {
        & (Join-Path $TargetDir "acpbot.ps1") start
        & (Join-Path $TargetDir "acpbot.ps1") status
    }
}

Write-Host ""
Write-Host "Ready." -ForegroundColor Green
Write-Host "  dir:     $TargetDir"
Write-Host "  config:  $TargetDir\.env"
Write-Host "  start:   cd `"$TargetDir`" ; .\acpbot.ps1 start"
Write-Host "  logs:    cd `"$TargetDir`" ; .\acpbot.ps1 logs 100"
Write-Host ""
