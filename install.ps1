$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:ACPBOT_REPO_URL) { $env:ACPBOT_REPO_URL } else { "https://github.com/AhooraZen/acpbot.git" }
$InstallDir = if ($env:ACPBOT_DIR) { $env:ACPBOT_DIR } else { "acpbot" }

Write-Host "acpbot installer (Windows)"
Write-Host "  MCP bridge (telegram_send_file, telegram_send_media_group, telegram_send_rich_message, antigravity_get_usage)"
Write-Host "  is started and registered automatically with every ACP session -- no manual MCP config needed."
Write-Host ""

if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
    Write-Host "Bun not found."
    $ans = Read-Host "Install Bun now via https://bun.sh/install.ps1? [y/N]"
    if ($ans -match '^[Yy]$') {
        powershell -c "irm https://bun.sh/install.ps1 | iex"
        $env:PATH = "$HOME\.bun\bin;$env:PATH"
    } else {
        throw "Install Bun 1.5.0+ and re-run."
    }
}

Write-Host "OK: Bun $(bun --version)"

if (-not (Get-Command agy -ErrorAction SilentlyContinue)) {
    Write-Warning "Antigravity CLI (agy) not found on PATH. Install and sign in before running acpbot (or set AGY_BIN in .env)."
} else {
    Write-Host "OK: agy found at $((Get-Command agy).Source)"
}

if ((Test-Path "package.json") -and (Test-Path "src/index.ts")) {
    $TargetDir = (Get-Location).Path
} elseif (Test-Path "$InstallDir\.git") {
    $TargetDir = (Resolve-Path $InstallDir).Path
} else {
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
        throw "git is required to clone $RepoUrl"
    }
    git clone $RepoUrl $InstallDir
    $TargetDir = (Resolve-Path $InstallDir).Path
}

Set-Location $TargetDir
Write-Host "Installing dependencies in $TargetDir..."
bun install

if (-not (Test-Path ".env")) {
    Copy-Item ".env.example" ".env"
    Write-Host "OK: Created .env from .env.example"
} else {
    Write-Host "OK: Existing .env preserved"
}

$envText = Get-Content ".env" -Raw
if ($envText -match '(?m)^TELEGRAM_BOT_TOKEN=(?:\s*|your_.*)$') {
    $botToken = Read-Host "TELEGRAM_BOT_TOKEN (from @BotFather, leave blank to edit later)"
    if ($botToken) {
        $envText = $envText -replace '(?m)^TELEGRAM_BOT_TOKEN=.*$', "TELEGRAM_BOT_TOKEN=$botToken"
    }
}
if ($envText -match '(?m)^ALLOWED_USER_IDS=(?:\s*|123456.*)$') {
    $userIds = Read-Host "ALLOWED_USER_IDS (comma-separated numeric IDs, leave blank to edit later)"
    if ($userIds) {
        $envText = $envText -replace '(?m)^ALLOWED_USER_IDS=.*$', "ALLOWED_USER_IDS=$userIds"
    }
}
Set-Content ".env" $envText -NoNewline

Write-Host ""
Write-Host "OK: Done! Next steps:"
Write-Host "  1. Check .env (at minimum TELEGRAM_BOT_TOKEN and ALLOWED_USER_IDS)"
Write-Host "  2. Run: cd `"$TargetDir`" ; bun run start"
