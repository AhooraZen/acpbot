param(
    [string]$Dir = "",
    [switch]$WithCore,
    [switch]$NoCore,
    [switch]$Restart,
    [switch]$NoRestart,
    [switch]$Yes,
    [switch]$Help
)

$ErrorActionPreference = "Stop"

if ($Help) {
    @"
acpbot updater (Windows PowerShell)

Usage:
  update.ps1 [-Dir <path>] [-WithCore | -NoCore] [-Restart | -NoRestart] [-Yes]

Options:
  -Dir <path>  Path to existing acpbot checkout (auto-detected if omitted)
  -WithCore    Always download/update Rust bot_core.dll
  -NoCore      Skip updating bot_core.dll
  -Restart     Restart via .\acpbot.ps1 restart without asking
  -NoRestart   Do not restart after updating
  -Yes         Non-interactive defaults (skip prompts)
  -Help        Show this help
"@
    exit 0
}

$CoreLatestUrl = if ($env:ACPBOT_CORE_URL) { $env:ACPBOT_CORE_URL } else { "https://github.com/AhooraZen/acpbot/releases/latest/download" }
$CoreFallbackUrl = "https://github.com/AhooraZen/acpbot/releases/download/bot-core-latest"

function Write-Step([string]$Num, [string]$Text) {
    Write-Host "[$Num] " -ForegroundColor Cyan -NoNewline
    Write-Host $Text -ForegroundColor White
}
function Write-Ok([string]$Text)   { Write-Host "  [OK] $Text" -ForegroundColor Green }
function Write-Warn([string]$Text) { Write-Host "  [!]  $Text" -ForegroundColor Yellow }

function Test-AcpBotDir([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    return (Test-Path (Join-Path $Path "package.json")) -and `
           (Test-Path (Join-Path $Path "src\index.ts")) -and `
           (Test-Path (Join-Path $Path ".git"))
}

function Get-PkgVersion([string]$Path) {
    try {
        return (Get-Content (Join-Path $Path "package.json") -Raw | ConvertFrom-Json).version
    } catch {
        return "unknown"
    }
}

function Find-AcpBotDir {
    if ($Dir) {
        if (Test-AcpBotDir $Dir) { return (Resolve-Path $Dir).Path }
        throw "Not an acpbot git checkout: $Dir"
    }
    if ($PSScriptRoot -and (Test-AcpBotDir $PSScriptRoot)) { return $PSScriptRoot }
    $cwd = (Get-Location).Path
    if (Test-AcpBotDir $cwd) { return $cwd }

    $candidates = @(
        $env:ACPBOT_DIR,
        (Join-Path $HOME "acpbot"),
        (Join-Path $HOME "Projects\acpbot"),
        (Join-Path $HOME "projects\acpbot"),
        (Join-Path $HOME "src\acpbot"),
        (Join-Path $HOME "dev\acpbot"),
        (Join-Path $HOME "Desktop\acpbot"),
        (Join-Path $HOME "Documents\acpbot"),
        "C:\acpbot",
        "C:\Projects\acpbot"
    )
    foreach ($c in $candidates) {
        if (Test-AcpBotDir $c) { return (Resolve-Path $c).Path }
    }
    return $null
}

Write-Host ""
Write-Host "acpbot updater" -ForegroundColor White
Write-Host ""

# [1/4] Locate checkout
Write-Step "1/4" "Locating acpbot..."
$AppDir = Find-AcpBotDir
if (-not $AppDir) {
    if ($Yes) { throw "Could not locate acpbot checkout. Re-run with -Dir <path>." }
    $entered = Read-Host "  Path to acpbot checkout"
    if (-not (Test-AcpBotDir $entered)) { throw "Not an acpbot git checkout: $entered" }
    $AppDir = (Resolve-Path $entered).Path
}
Set-Location $AppDir
$OldVer = Get-PkgVersion $AppDir
$OldSha = (git rev-parse --short HEAD 2>$null)
Write-Ok "Found $AppDir ($OldVer @ $OldSha)"

# [2/4] Pull latest code
Write-Step "2/4" "Pulling latest code..."
$dirty = git status --porcelain --untracked-files=no 2>$null
if ($dirty) { Write-Warn "Local tracked modifications detected; attempting fast-forward pull" }
git pull --ff-only
if ($LASTEXITCODE -ne 0) {
    throw "git pull --ff-only failed (resolve conflicts or stash changes first)"
}
$NewVer = Get-PkgVersion $AppDir
$NewSha = (git rev-parse --short HEAD 2>$null)
if ($OldSha -eq $NewSha) {
    Write-Ok "Already up to date ($NewVer @ $NewSha)"
} else {
    Write-Ok "Updated $OldVer ($OldSha) -> $NewVer ($NewSha)"
}

if ((Get-Command bun -ErrorAction SilentlyContinue) -and ($OldSha -ne $NewSha -or -not (Test-Path "node_modules"))) {
    bun install --frozen-lockfile 2>$null
    if ($LASTEXITCODE -ne 0) { bun install }
    Write-Ok "Dependencies synced"
}

# [3/4] Update Rust bot_core.dll
Write-Step "3/4" "Checking Rust bot_core..."
$osArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
$isX64 = ($env:PROCESSOR_ARCHITECTURE -eq "AMD64" -or $osArch -eq [System.Runtime.InteropServices.Architecture]::X64)
$coreAsset = if ($isX64) { "bot_core-windows-x86_64.dll" } else { $null }
$dllPath = Join-Path $AppDir "bin\bot_core.dll"

$doCore = $false
if ($coreAsset) {
    if ($WithCore) {
        $doCore = $true
    } elseif ($NoCore) {
        $doCore = $false
    } elseif (Test-Path $dllPath) {
        $doCore = $true
    } elseif (-not $Yes) {
        $ans = Read-Host "  Install optional Rust bot_core.dll (x86_64)? [y/N]"
        $doCore = ($ans -match '^[Yy]$')
    }
} else {
    Write-Warn "No prebuilt bot_core release for $($env:PROCESSOR_ARCHITECTURE) (TypeScript fallback active)"
}

if ($doCore) {
    $binDir = Join-Path $AppDir "bin"
    if (-not (Test-Path $binDir)) { New-Item -ItemType Directory -Path $binDir -Force | Out-Null }
    $tempDir = [System.IO.Path]::GetTempPath()
    $tmpCore = Join-Path $tempDir ("bot_core_" + [Guid]::NewGuid().ToString("N") + ".dll")
    $tmpSums = Join-Path $tempDir ("SHA256SUMS_" + [Guid]::NewGuid().ToString("N"))
    $downloadedFrom = $null

    foreach ($baseUrl in @($CoreLatestUrl, $CoreFallbackUrl)) {
        try {
            Invoke-WebRequest -Uri "$baseUrl/$coreAsset" -OutFile $tmpCore -UseBasicParsing
            $downloadedFrom = $baseUrl
            break
        } catch {
            continue
        }
    }

    if ($downloadedFrom) {
        $sumOk = $true
        try {
            Invoke-WebRequest -Uri "$downloadedFrom/SHA256SUMS" -OutFile $tmpSums -UseBasicParsing
            $line = Get-Content $tmpSums | Where-Object { $_ -match "\s$([regex]::Escape($coreAsset))$" } | Select-Object -First 1
            if ($line) {
                $expected = ($line -split '\s+')[0].ToLowerInvariant()
                $actual = (Get-FileHash -Path $tmpCore -Algorithm SHA256).Hash.ToLowerInvariant()
                if ($expected -and $expected -ne $actual) {
                    $sumOk = $false
                    Write-Warn "SHA-256 mismatch for $coreAsset -- keeping existing binary"
                }
            }
        } catch {
            # Proceed if SHA256SUMS unavailable
        }
        if ($sumOk) {
            Move-Item -Path $tmpCore -Destination $dllPath -Force
            Write-Ok "Updated bin\bot_core.dll ($coreAsset)"
        } else {
            Remove-Item $tmpCore -Force -ErrorAction SilentlyContinue
        }
    } else {
        Remove-Item $tmpCore -Force -ErrorAction SilentlyContinue
        Write-Warn "Could not download $coreAsset -- keeping existing setup"
    }
    Remove-Item $tmpSums -Force -ErrorAction SilentlyContinue
} elseif ($coreAsset) {
    Write-Host "    Skipped (TypeScript fallback active)" -ForegroundColor DarkGray
}

# [4/4] Optional restart
Write-Step "4/4" "Restart daemon?"
$doRestart = $false
if ($Restart) {
    $doRestart = $true
} elseif ($NoRestart) {
    $doRestart = $false
} elseif (-not $Yes) {
    $ans = Read-Host "  Restart acpbot now via .\acpbot.ps1 restart? [Y/n]"
    $doRestart = ($ans -eq "" -or $ans -match '^[Yy]$')
}

if ($doRestart) {
    & (Join-Path $AppDir "acpbot.ps1") restart
} else {
    Write-Host "    Skipped -- run .\acpbot.ps1 restart when ready" -ForegroundColor DarkGray
}

Write-Host ""
Write-Host "[OK] acpbot v$NewVer update complete" -ForegroundColor Green
Write-Host ""
