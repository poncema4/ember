# Starts the Ember terminal agent on Windows. Called by scripts\Ember-Terminal.cmd next to it.
# Checks Node.js and Ollama (offers to install a missing one with winget, only after a y), installs the
# agent's packages when they are missing or package-lock.json changed, then starts the agent in this window.
#
#   scripts\Ember-Terminal.cmd         start Ember (first run: setup asks which model to use)
#   scripts\Ember-Terminal.cmd --setup         choose the provider or model again
#   scripts\Ember-Terminal.cmd --provider openai --model gpt-6.2-sol
#   scripts\Ember-Terminal.cmd --cwd ..\my-app      (a relative folder is read from where you started)
#
# Every argument is passed to the agent unchanged, except a relative --cwd (made full from the folder
# the script was started in) and four that exist for the sandbox test
# (agent/tests/launcher.test.mjs), which passes fakes by full path so a test never reaches the real tools:
#   -NodeCmd <path>  -NpmCmd <path>  -OllamaCmd <path>  -WingetCmd <path>
# No admin rights are needed. No param block on purpose: agent flags such as --deep must not bind to
# PowerShell's own common parameters.

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$Repo = Split-Path -Parent $PSScriptRoot
$Agent = Join-Path $Repo 'agent'

# ---------------------------------------------------------------- arguments
$NodeCmd = ''; $NpmCmd = ''; $OllamaCmd = ''; $WingetCmd = ''
$Pass = @()
for ($i = 0; $i -lt $args.Count; $i++) {
    $a = "$($args[$i])"
    $hasValue = ($i + 1) -lt $args.Count
    if ($a -eq '-NodeCmd' -and $hasValue) { $i++; $NodeCmd = "$($args[$i])"; continue }
    if ($a -eq '-NpmCmd' -and $hasValue) { $i++; $NpmCmd = "$($args[$i])"; continue }
    if ($a -eq '-OllamaCmd' -and $hasValue) { $i++; $OllamaCmd = "$($args[$i])"; continue }
    if ($a -eq '-WingetCmd' -and $hasValue) { $i++; $WingetCmd = "$($args[$i])"; continue }
    $Pass += $a
}

# The agent runs in agent\, so a relative --cwd would be read from there. Read it from the folder the
# user started in instead: Ember-Terminal.cmd passes that folder in EMBER_START_DIR (it changes folder
# before calling this script); run directly, it is the current folder. --cwd=X is passed on as --cwd X.
$StartDir = "$env:EMBER_START_DIR"
Remove-Item Env:EMBER_START_DIR -ErrorAction SilentlyContinue
if (-not $StartDir) { $StartDir = (Get-Location).ProviderPath }
function Resolve-FromStart([string]$Path) {
    try {
        if ([System.IO.Path]::IsPathRooted($Path)) { return $Path }
        return [System.IO.Path]::GetFullPath((Join-Path $StartDir $Path))
    } catch { return $Path }
}
$Fixed = @()
for ($i = 0; $i -lt $Pass.Count; $i++) {
    $a = $Pass[$i]
    if ($a -eq '--cwd' -and ($i + 1) -lt $Pass.Count) {
        $v = "$($Pass[$i + 1])"
        if ($v.Trim() -and -not $v.StartsWith('--')) { $i++; $Fixed += '--cwd'; $Fixed += (Resolve-FromStart $v); continue }
    }
    if ($a.StartsWith('--cwd=') -and "$($a.Substring(6))".Trim()) {
        $Fixed += '--cwd'; $Fixed += (Resolve-FromStart $a.Substring(6)); continue
    }
    $Fixed += $a
}
$Pass = $Fixed

function Say([string]$Text) { Write-Host $Text }
function Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Stop-With([string]$Text) {
    Write-Host ''
    Write-Host $Text -ForegroundColor Yellow
    exit 1
}
function Ask-YesNo([string]$Question) {
    $a = Read-Host "$Question [y/N]"
    return ($a -match '^\s*[yY]')
}
function Update-PathFromSystem {
    # Installers update PATH for new windows only; reload it here so a new tool works right away.
    $m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $u = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = (@($m, $u) | Where-Object { $_ }) -join ';'
}
function Find-Tool([string]$Given, [string]$Name, [string[]]$KnownPaths) {
    # A path given on the command line is the only one used (the test relies on this).
    if ($Given) { if (Test-Path -LiteralPath $Given) { return $Given } else { return $null } }
    $c = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return $c.Source }
    foreach ($p in $KnownPaths) { if ($p -and (Test-Path -LiteralPath $p)) { return $p } }
    return $null
}
function Find-Winget { return (Find-Tool $WingetCmd 'winget.exe' @()) }
function Install-WithWinget([string]$Label, [string]$Id) {
    $w = Find-Winget
    if (-not $w) {
        Say 'winget (the installer built into Windows) is not available here, so it must be installed by hand (link above).'
        return $false
    }
    if (-not (Ask-YesNo "Install $Label now with winget (no admin needed)?")) { return $false }
    Say "Installing $Label ..."
    & $w install -e --id $Id --accept-package-agreements --accept-source-agreements --silent
    if ($LASTEXITCODE -ne 0) { Say "winget reported a problem installing $Label (code $LASTEXITCODE); checking anyway." }
    Update-PathFromSystem
    return $true
}

# The Node.js version the agent needs, from agent/package.json ("engines": {"node": ">=22"}).
$NodeMin = 22
try {
    $pkg = Get-Content -Raw -LiteralPath (Join-Path $Agent 'package.json') | ConvertFrom-Json
    if ("$($pkg.engines.node)" -match '(\d+)') { $NodeMin = [int]$Matches[1] }
} catch { }

Say ''
Say 'Ember terminal agent'
Say "Ember folder: $Repo"
if (-not (Test-Path -LiteralPath (Join-Path $Agent 'package.json'))) {
    Stop-With "The agent folder is missing ($Agent). Download the whole repository (ZIP or git clone) and run this again."
}

# ---------------------------------------------------------------- 1. Node.js
Step "Checking Node.js ($NodeMin or newer)"
$NodeKnown = @((Join-Path "$env:ProgramFiles" 'nodejs\node.exe'), (Join-Path "$env:LOCALAPPDATA" 'Programs\nodejs\node.exe'))
function Get-NodeMajor([string]$Node) {
    $v = "$(& $Node --version 2>$null)".Trim()
    if ($v -match '^v?(\d+)\.') { return [int]$Matches[1] }
    return 0
}
$Node = Find-Tool $NodeCmd 'node.exe' $NodeKnown
$NodeMajor = 0
if ($Node) { $NodeMajor = Get-NodeMajor $Node }
if ($NodeMajor -lt $NodeMin) {
    if ($Node) { Say "Node.js $NodeMajor is installed, but Ember needs $NodeMin or newer." }
    else { Say 'Node.js is not installed. Ember runs on Node.js.' }
    Say '  Download: https://nodejs.org (the LTS version)'
    if (Install-WithWinget 'Node.js LTS' 'OpenJS.NodeJS.LTS') {
        $Node = Find-Tool $NodeCmd 'node.exe' $NodeKnown
        $NodeMajor = 0
        if ($Node) { $NodeMajor = Get-NodeMajor $Node }
    }
}
if ($NodeMajor -lt $NodeMin) {
    Stop-With ("Node.js $NodeMin or newer is needed. Install the LTS version from https://nodejs.org,`n" +
        'then close this window and double-click scripts\Ember-Terminal.cmd again.')
}
Say "Node.js: version $NodeMajor ($Node)"

# npm.cmd, never npm: Windows PowerShell refuses npm.ps1 when running scripts is disabled.
$Npm = $NpmCmd
if (-not $Npm) {
    $besideNode = Join-Path (Split-Path -Parent $Node) 'npm.cmd'
    if (Test-Path -LiteralPath $besideNode) { $Npm = $besideNode }
    else {
        $c = Get-Command 'npm.cmd' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($c) { $Npm = $c.Source }
    }
}
if (-not $Npm -or -not (Test-Path -LiteralPath $Npm)) {
    Stop-With 'npm (it comes with Node.js) was not found. Reinstall Node.js LTS from https://nodejs.org and run this again.'
}

# ---------------------------------------------------------------- 2. Ollama (local models only)
# Skipped when the agent will use a cloud provider: --provider <name> here, or EMBER_PROVIDER in agent/.env.
$Provider = ''
$WantsSetup = $Pass -contains '--setup'
for ($i = 0; $i -lt $Pass.Count; $i++) {
    if ($Pass[$i] -eq '--provider' -and ($i + 1) -lt $Pass.Count) { $Provider = $Pass[$i + 1] }
}
$EnvFile = Join-Path $Agent '.env'
if (-not $Provider -and (Test-Path -LiteralPath $EnvFile)) {
    foreach ($line in (Get-Content -LiteralPath $EnvFile -ErrorAction SilentlyContinue)) {
        if ($line -match '^\s*EMBER_PROVIDER\s*=\s*["'']?([A-Za-z0-9_-]+)') { $Provider = $Matches[1] }
    }
}
Step 'Checking Ollama (runs local models)'
if ($Provider -and $Provider -ne 'local' -and -not $WantsSetup) {
    Say "Ember is set to use $Provider, so Ollama is not needed. (Run scripts\Ember-Terminal.cmd --setup to choose again.)"
}
else {
    $OllamaKnown = @((Join-Path "$env:LOCALAPPDATA" 'Programs\Ollama\ollama.exe'))
    $Ollama = Find-Tool $OllamaCmd 'ollama.exe' $OllamaKnown
    if (-not $Ollama) {
        Say 'Ollama is not installed. It is only needed for local models (free, private, no API key);'
        Say 'with a cloud provider and an API key, Ember works without it.'
        Say '  Download: https://ollama.com/download'
        if (Install-WithWinget 'Ollama' 'Ollama.Ollama') { $Ollama = Find-Tool $OllamaCmd 'ollama.exe' $OllamaKnown }
    }
    if ($Ollama) {
        & $Ollama list 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Say 'Ollama is installed but not running; starting it in the background...'
            try { Start-Process -FilePath $Ollama -ArgumentList 'serve' -WindowStyle Hidden -ErrorAction Stop } catch { }
            for ($t = 0; $t -lt 15; $t++) {
                Start-Sleep -Seconds 1
                & $Ollama list 2>&1 | Out-Null
                if ($LASTEXITCODE -eq 0) { break }
            }
        }
        if ($LASTEXITCODE -eq 0) { Say "Ollama: running ($Ollama)" }
        else { Say 'Ollama did not answer yet. Ember setup checks again and lets you retry (press r).' }
    }
    else {
        Say 'Continuing without Ollama: choose a cloud provider and paste its API key in setup.'
    }
}

# ---------------------------------------------------------------- 3. Agent packages
Step 'Checking the agent packages'
$Lock = Join-Path $Agent 'package-lock.json'
$Modules = Join-Path $Agent 'node_modules'
$Stamp = Join-Path $Modules '.ember-terminal-installed'
$Want = (Get-FileHash -LiteralPath $Lock -Algorithm SHA256).Hash.ToLowerInvariant()  # lowercase, as ember-terminal.sh writes it
$Have = ''
if (Test-Path -LiteralPath $Stamp) { $Have = "$(Get-Content -Raw -LiteralPath $Stamp)".Trim() }
if ((Test-Path -LiteralPath $Modules) -and $Have -eq $Want) {
    Say 'Packages already installed.'
}
else {
    Say 'Installing the agent packages (once, and again only when package-lock.json changes)...'
    Say 'This can take a few minutes. "npm warn" and "npm notice" lines are normal; only a failure stops here.'
    Push-Location $Agent
    # npm writes its warnings to stderr. Windows PowerShell shows a native command's stderr as a red
    # NativeCommandError block when output is redirected, which reads like a failure. Each line is
    # printed as plain text instead; the exit code still decides success.
    & $Npm ci --no-audit --no-fund 2>&1 | ForEach-Object { Write-Host "$_" }
    $code = $LASTEXITCODE
    Pop-Location
    if ($code -ne 0) {
        Stop-With 'Installing the packages failed (see the message above). Check the internet connection and run this again.'
    }
    New-Item -ItemType Directory -Force -Path $Modules | Out-Null
    Set-Content -LiteralPath $Stamp -Value $Want -Encoding ascii
}

# ---------------------------------------------------------------- 4. Start the agent
Step 'Starting Ember'
Push-Location $Agent
if ($Pass.Count -gt 0) { & $Npm run dev -- @Pass } else { & $Npm run dev }
$code = $LASTEXITCODE
Pop-Location
exit $code
