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
$Mode = if ($Full) { 'full' } else { 'quick' }
$Out = Join-Path $env:USERPROFILE "Desktop\Ember-Output\$Size"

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

Say ''
Say "Ember builder: $Name ($Size, $Mode build)"
Say "Repo folder: $Repo"
Say "Output folder: $Out"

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
if ($smi -match 'CUDA Version:\s*([0-9]+\.[0-9]+)') { $cudaDriver = [version]$Matches[1] }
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

# ---------------------------------------------------------------- 2. Python 3.12 and git
Step 'Checking Python 3.12 and git'
$SysPy = $null
if (Test-Command 'py') {
    $p = (& py -3.12 -c "import sys; print(sys.executable)" 2>$null)
    if ($LASTEXITCODE -eq 0 -and $p) { $SysPy = $p.Trim() }
}
if (-not $SysPy) {
    foreach ($n in @('python', 'python3')) {
        $c = Get-Command $n -ErrorAction SilentlyContinue
        if ($c) {
            $v = (& $c.Source -c "import sys; print('%d.%d' % sys.version_info[:2])" 2>$null)
            if ($LASTEXITCODE -eq 0 -and "$v".Trim() -eq '3.12') { $SysPy = $c.Source; break }
        }
    }
}
if (-not $SysPy) {
    Stop-With ("Python 3.12 is not installed.`n" +
        "Download it from https://www.python.org/downloads/windows/ (pick the latest 3.12 'Windows installer (64-bit)'),`n" +
        "tick 'Add python.exe to PATH' in the installer, then run this again.")
}
Say "Python 3.12: $SysPy"
if (-not (Test-Command 'git')) {
    Stop-With ("git is not installed. Download it from https://git-scm.com/download/win (the default options are fine),`n" +
        "then run this again.")
}
Say 'git: found'

# ---------------------------------------------------------------- 3. Ollama and GitHub (optional)
Step 'Checking Ollama and GitHub sign-in'
$HaveOllama = Test-Command 'ollama'
if ($HaveOllama) { Say 'Ollama: found (the finished model will be added to it and scored)' }
else {
    Say 'Ollama: not installed. The model will still be built, but it cannot be added to Ollama or scored.'
    Say '        Install it from https://ollama.com/download and run this again to finish those steps.'
}
$HaveGh = Test-Command 'gh'
$GhSignedIn = $false
if ($HaveGh) { & gh auth status 2>&1 | Out-Null; $GhSignedIn = ($LASTEXITCODE -eq 0) }
if ($GhSignedIn) { Say 'GitHub: signed in' }
else {
    Say 'GitHub: not signed in. Signing in (free account) lets the script download three more data sources:'
    Say '        MCP tool descriptions (needed), real-code pairs and GitHub security advisories.'
    if (-not $HaveGh) {
        Say '        The GitHub CLI is not installed: get it from https://cli.github.com/ and run this again.'
    }
    elseif (Ask-YesNo 'Sign in to GitHub now (opens your browser)?') {
        & gh auth login --hostname github.com --git-protocol https --web
        & gh auth status 2>&1 | Out-Null
        $GhSignedIn = ($LASTEXITCODE -eq 0)
    }
}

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
$Want = "torch=$($Torch.torch)+$($Torch.cu) req=$ReqHash"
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
    if ($listed -match [regex]::Escape($Name)) { Say "The model is in Ollama: try it with  ollama run $Name" }
}
Say "Everything is in $Out"
Say '  the .gguf model file, the Modelfile, report.md (scores and training summary), scores.json, logs'
Invoke-Item $Out

# ---------------------------------------------------------------- 7. Upload to GitHub Releases (asks first)
Say ''
if (-not (Ask-YesNo "Upload the model to the GitHub Releases of $GitHubRepo so your laptop can download it?")) {
    Say 'Not uploaded. You can run this file again later and answer y; the build itself is not repeated.'
    exit 0
}
if (-not (Test-Command 'gh')) {
    Stop-With 'The GitHub CLI is needed for the upload. Install it from https://cli.github.com/ and run this again.'
}
& gh auth status 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) {
    Say 'Signing in to GitHub in your browser...'
    & gh auth login --hostname github.com --git-protocol https --web
    & gh auth status 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Stop-With 'GitHub sign-in did not finish. Run this again to retry the upload.' }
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
& gh release view $Tag --repo $GitHubRepo 2>&1 | Out-Null
if ($LASTEXITCODE -eq 0) {
    Say "Release $Tag already exists: replacing its files..."
    & gh release upload $Tag @Files --repo $GitHubRepo --clobber
}
else {
    Say "Creating release $Tag and uploading $($Files.Count) files (a few GB can take a while)..."
    & gh release create $Tag @Files --repo $GitHubRepo --title "$Name ($Size, $Mode build) $(Get-Date -Format 'yyyy-MM-dd')" --notes-file (Join-Path $Out 'report.md')
}
if ($LASTEXITCODE -ne 0) { Stop-With 'The upload did not finish. Run this file again and answer y: finished files are replaced, nothing is rebuilt.' }
Say ''
Say "Uploaded: https://github.com/$GitHubRepo/releases/tag/$Tag"
Say "On the laptop, from the llm folder:  .venv\Scripts\python.exe -m ember.fetch_release --size $Size"
Remove-Item -Recurse -Force $Upload
exit 0
