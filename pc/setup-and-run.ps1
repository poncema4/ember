# Ember one-click build for a Windows PC with an NVIDIA GPU.
# Called by Ember.cmd, Ember-Pro.cmd and Ember-Max.cmd. Safe to run again: it continues where it stopped.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File pc\setup-and-run.ps1 -Size pro [-Full]
#
# No secrets are stored: GitHub sign-in is handled by the GitHub CLI (gh) in the browser.

param(
    [ValidateSet('mini', 'ember', 'pro', 'max')]
    [string]$Size = 'ember',
    [switch]$Full,
    [string]$GitHubRepo = 'poncema4/ember'
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$env:PYTHONUTF8 = '1'
$env:PYTHONUNBUFFERED = '1'
$env:HF_HUB_DISABLE_SYMLINKS_WARNING = '1'

$Repo = Split-Path -Parent $PSScriptRoot
$Llm = Join-Path $Repo 'llm'
$Venv = Join-Path $Repo '.venv-pc'
$Py = Join-Path $Venv 'Scripts\python.exe'
$Names = @{ mini = 'ember-mini'; ember = 'ember'; pro = 'ember-pro'; max = 'ember-max' }
$Name = $Names[$Size]
# Release title, the same style for every size: 'Ember Pro (4B) <em dash> 2026-12-21' (the dash is written as [char]0x2014 to keep this file ASCII).
$Titles = @{ mini = 'Ember Mini (0.8B)'; ember = 'Ember (2B)'; pro = 'Ember Pro (4B)'; max = 'Ember Max (9B)' }
$Mode = if ($Full) { 'full' } else { 'quick' }
# Inside the repo folder (git-ignored), not on the Desktop: a OneDrive-synced Desktop would upload the multi-GB model.
$Out = Join-Path $Repo "output\$Size"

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
function Test-Command([string]$Name) { return [bool](Get-Command $Name -ErrorAction SilentlyContinue) }
# Runs a quick check command with a time limit, output hidden. Returns its exit code, or $null when it did not
# finish in time (it is then stopped). Without the limit a stalled `gh auth status` (for example while GitHub
# refreshes the sign-in) left the build waiting at "Checking Ollama and GitHub sign-in" with no message.
function Invoke-Check([string]$Exe, [string]$Arguments, [int]$Seconds) {
    $path = (Get-Command $Exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (-not $path) { return -1 }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $path
    $psi.Arguments = $Arguments
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    # Read both streams in the background so a full output buffer can never block the command.
    $null = $p.StandardOutput.ReadToEndAsync()
    $null = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit($Seconds * 1000)) {
        try { $p.Kill() } catch { }
        return $null
    }
    return $p.ExitCode
}

Say ''
Say "Ember builder: $Name ($Size, $Mode build)"
Say "Repo folder: $Repo"
Say "Output folder: $Out"
if ($Repo -match 'OneDrive') {
    Say ''
    Say 'Warning: this folder is inside OneDrive. The build writes tens of GB (data, models), which OneDrive would'
    Say 'try to upload. Move the extracted folder outside OneDrive (for example D:\ember or C:\ember) and run it from there.'
    if (-not (Ask-YesNo 'Continue here anyway?')) { exit 1 }
}

# ---------------------------------------------------------------- 1. NVIDIA GPU
Step 'Checking the graphics card'
if (-not (Test-Command 'nvidia-smi')) {
    Stop-With ("No NVIDIA graphics card driver found (nvidia-smi is missing).`n" +
        "Ember trains on an NVIDIA GPU. Install the latest driver from https://www.nvidia.com/Download/index.aspx and run this again.")
}
$gpu = (& nvidia-smi '--query-gpu=name,memory.total' '--format=csv,noheader' 2>$null | Select-Object -First 1)
$smi = (& nvidia-smi 2>$null) -join "`n"
if (-not $gpu) {
    Stop-With 'nvidia-smi did not report a GPU. Restart the computer or reinstall the NVIDIA driver, then run this again.'
}
$cudaDriver = [version]'0.0'
# Newer drivers word this line differently ("CUDA Version", "CUDA Driver Version", "CUDA UMD Version"),
# so accept any "CUDA ... <major>.<minor>" on one line.
if ($smi -match 'CUDA[A-Za-z ]{0,25}:?\s*([0-9]{1,2}\.[0-9]{1,2})') { $cudaDriver = [version]$Matches[1] }
if ($cudaDriver -lt [version]'1.0') {
    # Fallback: the driver version number. NVIDIA's minimums: CUDA 13.0 needs driver 580+, CUDA 12.8 needs 570+.
    $drv = (& nvidia-smi '--query-gpu=driver_version' '--format=csv,noheader' 2>$null | Select-Object -First 1)
    if ("$drv" -match '^\s*([0-9]+)\.') {
        $major = [int]$Matches[1]
        if ($major -ge 580) { $cudaDriver = [version]'13.0' } elseif ($major -ge 570) { $cudaDriver = [version]'12.8' }
        Say "Driver $("$drv".Trim()): using the CUDA level it guarantees ($cudaDriver)"
    }
}
if ($cudaDriver -lt [version]'1.0') {
    # Still unknown: use the CUDA 12.8 build. If the driver can't run it, the GPU test after installing PyTorch says so.
    $cudaDriver = [version]'12.8'
    Say 'Could not read the CUDA version from the driver; trying the CUDA 12.8 build (checked once PyTorch is installed).'
}
Say "GPU: $gpu (driver supports CUDA $cudaDriver)"

# PyTorch builds for Windows / Python 3.12 on download.pytorch.org (checked 2026-12-21). The newest
# one the driver supports is used; RTX 50-series cards need CUDA 12.8 or newer.
$TorchBuilds = @(
    @{ cu = 'cu135'; min = [version]'13.5'; torch = '2.16.0' },
    @{ cu = 'cu134'; min = [version]'13.4'; torch = '2.16.0' },
    @{ cu = 'cu132'; min = [version]'13.2'; torch = '2.16.0' },
    @{ cu = 'cu130'; min = [version]'13.0'; torch = '2.14.1' },
    @{ cu = 'cu128'; min = [version]'12.8'; torch = '2.9.1' }
)
$Torch = $TorchBuilds | Where-Object { $cudaDriver -ge $_.min } | Select-Object -First 1
if (-not $Torch) {
    Stop-With ("Your NVIDIA driver supports CUDA $cudaDriver; PyTorch needs 12.8 or newer for this script.`n" +
        "Update the driver from https://www.nvidia.com/Download/index.aspx and run this again.")
}

# ---------------------------------------------------------------- 2. Install missing tools (asks once)
# Python 3.12 or 3.13: every pinned package has Windows wheels for both (checked 2026-12-21).
function Find-Python {
    if (Test-Command 'py') {
        foreach ($ver in @('3.12', '3.13')) {
            $p = (& py "-$ver" -c "import sys; print(sys.executable)" 2>$null)
            if ($LASTEXITCODE -eq 0 -and $p) { return "$p".Trim() }
        }
    }
    foreach ($n in @('python', 'python3')) {
        $c = Get-Command $n -ErrorAction SilentlyContinue
        if ($c -and $c.Source -notmatch 'WindowsApps') {  # skip the Microsoft Store stub
            $v = (& $c.Source -c "import sys; print('%d.%d' % sys.version_info[:2])" 2>$null)
            if ($LASTEXITCODE -eq 0 -and @('3.12', '3.13') -contains "$v".Trim()) { return $c.Source }
        }
    }
    foreach ($dir in @('Python312', 'Python313')) {  # a fresh per-user install that PATH doesn't show yet
        $p = Join-Path $env:LOCALAPPDATA "Programs\Python\$dir\python.exe"
        if (Test-Path $p) { return $p }
    }
    return $null
}
function Update-PathFromSystem {
    # Installers update PATH for new windows only; reload it here so the new tools work right away.
    $m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $u = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = (@($m, $u) | Where-Object { $_ }) -join ';'
}

Step 'Checking the tools Ember needs (Python, git, GitHub CLI, Ollama)'
$Tools = @(
    @{ name = 'Python 3.12'; id = 'Python.Python.3.12'; present = [bool](Find-Python) },
    @{ name = 'git'; id = 'Git.Git'; present = (Test-Command 'git') },
    @{ name = 'GitHub CLI'; id = 'GitHub.cli'; present = (Test-Command 'gh') },
    @{ name = 'Ollama'; id = 'Ollama.Ollama'; present = (Test-Command 'ollama') }
)
$Missing = @($Tools | Where-Object { -not $_.present })
foreach ($t in $Tools) { Say ("  {0,-12} {1}" -f $t.name, $(if ($t.present) { 'installed' } else { 'missing' })) }
if ($Missing.Count -gt 0) {
    if (Test-Command 'winget') {
        Say ''
        Say ('These will be installed with winget, the installer built into Windows: ' + (($Missing | ForEach-Object { $_.name }) -join ', '))
        if (Ask-YesNo 'Install them now?') {
            foreach ($t in $Missing) {
                Say "Installing $($t.name) ..."
                & winget install -e --id $t.id --accept-package-agreements --accept-source-agreements --silent
                if ($LASTEXITCODE -ne 0) { Say "  winget reported a problem installing $($t.name) (code $LASTEXITCODE); checking anyway." }
                Update-PathFromSystem
            }
        }
    } else {
        Say 'winget (the Windows installer tool) is not available, so missing tools must be installed by hand (links below).'
    }
}

Step 'Checking Python (3.12 or 3.13) and git'
$SysPy = Find-Python
if (-not $SysPy) {
    Stop-With ("Python 3.12 or 3.13 is not installed.`n" +
        "Download the Python 3.12.10 installer: https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe`n" +
        "(or the latest 3.13 'Windows installer (64-bit)' from https://www.python.org/downloads/windows/),`n" +
        "tick 'Add python.exe to PATH' in the installer, then run this again.")
}
Say "Python: $SysPy"
if (-not (Test-Command 'git')) {
    Stop-With ("git is not installed. Download it from https://git-scm.com/download/win (the default options are fine),`n" +
        "then run this again.")
}
Say 'git: found'

# ---------------------------------------------------------------- 3. Ollama and GitHub (optional)
Step 'Checking Ollama and GitHub sign-in'
$HaveOllama = Test-Command 'ollama'
if ($HaveOllama) {
    # A fresh install may not have its background service running yet: start it if it doesn't answer.
    $code = Invoke-Check 'ollama' 'list' 20
    if ($null -eq $code) { Say 'Ollama did not answer within 20 seconds; starting it.' }
    if ($code -ne 0) {
        Start-Process -FilePath 'ollama' -ArgumentList 'serve' -WindowStyle Hidden
        Start-Sleep -Seconds 5
    }
    Say 'Ollama: found (the finished model will be added to it and scored)'
}
else {
    Say 'Ollama: not installed. The model will still be built, but it cannot be added to Ollama or scored.'
    Say '        Install it from https://ollama.com/download and run this again to finish those steps.'
}
# GitHub sign-in is required (checked here, before anything long): the safe agent-security examples
# (real MCP tool descriptions) are read through the GitHub CLI.
if (-not (Test-Command 'gh')) {
    Stop-With ("The GitHub CLI (gh) is needed: Ember's training data includes real MCP tool descriptions read from GitHub.`n" +
        "Install it from https://cli.github.com/ (a free GitHub account is enough), then run this again.")
}
$code = Invoke-Check 'gh' 'auth status' 30
if ($null -eq $code) {
    Say 'GitHub did not answer within 30 seconds (the sign-in may be refreshing, or the internet is slow). Trying once more...'
    $code = Invoke-Check 'gh' 'auth status' 60
    if ($null -eq $code) {
        Stop-With ("Could not reach GitHub to check the sign-in. Check the internet connection, or run  gh auth status`n" +
            "in another window to see what it says, then run this again. Nothing was lost; it continues where it stopped.")
    }
}
if ($code -ne 0) {
    Say 'GitHub: not signed in. Signing in (free account) is needed for part of the training data.'
    if (-not (Ask-YesNo 'Sign in to GitHub now (opens your browser)?')) {
        Stop-With 'Not signed in, so the build cannot start. Run this again and answer y, or run  gh auth login  first.'
    }
    & gh auth login --hostname github.com --git-protocol https --web
    if ((Invoke-Check 'gh' 'auth status' 60) -ne 0) { Stop-With 'GitHub sign-in did not finish. Run this again to retry.' }
}
Say 'GitHub: signed in'
$PyVer = (& $SysPy -c "import sys; print('%d.%d' % sys.version_info[:2])" 2>$null)

# ---------------------------------------------------------------- 4. Python environment
Step "Preparing the Python environment ($Venv)"
if (-not (Test-Path $Py)) {
    Say 'Creating the environment (once)...'
    & $SysPy -m venv $Venv
    if ($LASTEXITCODE -ne 0) { Stop-With "Could not create $Venv." }
}
$ReqFiles = @('requirements.txt', 'requirements-finetune.txt', 'requirements-pc.txt') | ForEach-Object { Join-Path $Llm $_ }
$ReqHash = ($ReqFiles | ForEach-Object { (Get-FileHash $_ -Algorithm SHA256).Hash }) -join ''
$Stamp = Join-Path $Venv 'ember-installed.txt'
$Want = "py=$PyVer torch=$($Torch.torch)+$($Torch.cu) req=$ReqHash"
if ((Test-Path $Stamp) -and ((Get-Content $Stamp -Raw).Trim() -eq $Want)) {
    Say 'Packages already installed.'
}
else {
    Say "Installing PyTorch $($Torch.torch) for CUDA ($($Torch.cu)) and the other packages. This downloads about 3 GB once..."
    & $Py -m pip install --upgrade pip --quiet
    & $Py -m pip install "torch==$($Torch.torch)" --index-url "https://download.pytorch.org/whl/$($Torch.cu)"
    if ($LASTEXITCODE -ne 0) { Stop-With 'Installing PyTorch failed (see the message above). Check the internet connection and run this again.' }
    & $Py -m pip install -r $ReqFiles[0] -r $ReqFiles[1] -r $ReqFiles[2]
    if ($LASTEXITCODE -ne 0) { Stop-With 'Installing the packages failed (see the message above). Run this again to retry.' }
    Set-Content -Path $Stamp -Value $Want -Encoding ascii
}
& $Py -c "import sys, torch; sys.exit(0 if torch.cuda.is_available() else 1)"
if ($LASTEXITCODE -ne 0) {
    Stop-With ("PyTorch cannot see the GPU. Update the NVIDIA driver, restart the computer and run this again.`n" +
        "If it still fails, delete the folder $Venv and run this again.")
}
Say 'PyTorch sees the GPU.'

# ---------------------------------------------------------------- 5. Build
Step "Building $Name. This takes hours; progress and the time left are printed as it goes."
Say 'You can stop it at any time (close this window or press Ctrl+C) and run the same file again later: it continues.'
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$BuildArgs = @('-m', 'ember.build_model', '--size', $Size, '--output', $Out)
if ($Full) { $BuildArgs += '--full' }
Push-Location $Llm
& $Py @BuildArgs
$BuildCode = $LASTEXITCODE
Pop-Location
if ($BuildCode -ne 0) {
    Stop-With ("The build stopped before the end (see the message above). The log is $Out\build.log and the`n" +
        "working files are in $Repo\models\build. Run the same file again to continue where it stopped.")
}

# ---------------------------------------------------------------- 6. Ollama + output
Step 'Done'
if ($HaveOllama) {
    $listed = (& ollama list 2>$null) -join "`n"
    if ($listed -match [regex]::Escape($Name)) { Say "The model is in Ollama: try it with  ollama run $Name --think=false" }
}
Say "Everything is in $Out"
Say '  the .gguf model file, the Modelfile, report.md (scores and training summary), scores.json, logs'
Invoke-Item $Out

# ---------------------------------------------------------------- 7. Upload to GitHub Releases (asks first)
Say ''
Say "The repository $GitHubRepo is PUBLIC: an uploaded model file can be downloaded by anyone."
if (-not (Ask-YesNo "Upload the model to the public GitHub Releases of $GitHubRepo so your laptop can download it?")) {
    Say 'Not uploaded. You can run this file again later and answer y; the build itself is not repeated.'
    exit 0
}
if (-not (Test-Command 'gh')) {
    Stop-With 'The GitHub CLI is needed for the upload. Install it from https://cli.github.com/ and run this again.'
}
$code = Invoke-Check 'gh' 'auth status' 30
if ($null -eq $code) {
    Say 'GitHub did not answer within 30 seconds (the sign-in may be refreshing). Trying once more...'
    $code = Invoke-Check 'gh' 'auth status' 60
    if ($null -eq $code) {
        Stop-With ("Could not reach GitHub. The finished model is kept in $Out.`n" +
            "Check the internet connection, then run this again and answer y: the build is not repeated, only the upload.")
    }
}
if ($code -ne 0) {
    Say 'Signing in to GitHub in your browser...'
    & gh auth login --hostname github.com --git-protocol https --web
    if ((Invoke-Check 'gh' 'auth status' 60) -ne 0) { Stop-With 'GitHub sign-in did not finish. Run this again to retry the upload.' }
}
Say 'Preparing the upload (the model is cut into parts under 2 GB, with a manifest of SHA-256 checksums)...'
Push-Location $Llm
& $Py -m ember.release prepare $Out
$PrepCode = $LASTEXITCODE
Pop-Location
if ($PrepCode -ne 0) { Stop-With 'Preparing the upload failed (see the message above).' }
$Upload = Join-Path $Out 'upload'
$Files = @(Get-ChildItem -Path $Upload -File | ForEach-Object { $_.FullName })
$Tag = "$Name-" + (Get-Date -Format 'yyyyMMdd')
$Retry = 'The upload did not finish. Run this file again and answer y: files are uploaded again, nothing is rebuilt.'
& gh release view $Tag --repo $GitHubRepo 2>&1 | Out-Null
if ($LASTEXITCODE -eq 0) {
    Say "Release $Tag already exists: replacing its files..."
    & gh release upload $Tag @Files --repo $GitHubRepo --clobber
}
else {
    # A draft is invisible to the laptop's fetch_release until every part is up and checked.
    Say "Creating draft release $Tag and uploading $($Files.Count) files (a few GB can take a while)..."
    & gh release create $Tag @Files --repo $GitHubRepo --draft --title "$($Titles[$Size]) $([char]0x2014) $(Get-Date -Format 'yyyy-MM-dd')" --notes-file (Join-Path $Out 'report.md')
}
if ($LASTEXITCODE -ne 0) { Stop-With $Retry }
Say 'Checking that every file arrived with the right size...'
$Remote = (& gh release view $Tag --repo $GitHubRepo --json assets) -join '' | ConvertFrom-Json
$Bad = @()
foreach ($f in Get-ChildItem -Path $Upload -File) {
    $a = $Remote.assets | Where-Object { $_.name -eq $f.Name }
    if (-not $a -or [int64]$a.size -ne $f.Length) { $Bad += $f.Name }
}
if ($Bad.Count -gt 0) { Stop-With ("These files are missing or incomplete on GitHub: $($Bad -join ', ')`n" + $Retry) }
& gh release edit $Tag --repo $GitHubRepo --draft=false
if ($LASTEXITCODE -ne 0) { Stop-With 'All files are uploaded but publishing the release failed. Run this again and answer y.' }
Say ''
Say "Published: https://github.com/$GitHubRepo/releases/tag/$Tag"
Say "On the laptop, from the llm folder:  .venv\Scripts\python.exe -m ember.fetch_release --size $Size"
Remove-Item -Recurse -Force $Upload
exit 0
