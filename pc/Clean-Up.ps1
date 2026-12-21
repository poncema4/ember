# Ember clean-up: gives back all the disk space the PC builds used, once the models are on GitHub Releases.
# One question, then everything Ember put on this PC is removed. Python, git, the GitHub CLI and
# Ollama itself are never removed.
#   Clean-Up.cmd               remove everything (asks once)
#   Clean-Up.cmd -BetweenSizes only if the disk fills up mid-way: remove finished models, keep data and packages
# -OllamaCmd / -GhCmd exist for the sandbox test (llm/tests/test_cleanup_script.py), which passes fakes so a test can never
# touch the real Ollama models or GitHub.
param([switch]$BetweenSizes, [string]$OllamaCmd = 'ollama', [string]$GhCmd = 'gh')
$ErrorActionPreference = 'Stop'
$Repo = Split-Path -Parent $PSScriptRoot
$GitHubRepo = 'poncema4/ember'

function Say([string]$Text) { Write-Host $Text }
function Ask-YesNo([string]$Question) {
    $a = Read-Host "$Question [y/N]"
    return ($a -match '^\s*[yY]')
}
function Wait-Close { Read-Host 'Press Enter to close' | Out-Null }
function Size-Bytes([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return 0 }
    $s = (Get-ChildItem -LiteralPath $Path -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
    if ($null -eq $s) { return 0 }
    return [double]$s
}
function GB([double]$Bytes) { return ('{0:N1} GB' -f ($Bytes / 1GB)) }
function Remove-Folder([string]$Path) {
    if (Test-Path -LiteralPath $Path) {
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $Path) { Say "  could not remove everything in $Path (a file may be in use); close other windows and run this again" }
        else { Say "  removed $Path" }
    }
}

# A build holds an OS lock on byte 0 of this file while it runs (build_model.py, BuildLock).
function Test-BuildRunning {
    if (-not $env:LOCALAPPDATA) { return $false }
    $lock = Join-Path $env:LOCALAPPDATA 'ember\one-build-at-a-time.lock'
    if (-not (Test-Path -LiteralPath $lock)) { return $false }
    try { $fs = [System.IO.File]::Open($lock, 'Open', 'ReadWrite', 'ReadWrite') } catch { return $false }
    try { $fs.Lock(0, 1); $fs.Unlock(0, 1); return $false } catch { return $true } finally { $fs.Close() }
}

$Models = Join-Path $Repo 'models'
$Output = Join-Path $Repo 'output'
$Data = Join-Path $Repo 'data'
# Python and Node packages Ember installed: the PC build's environment, the laptop's training environment
# (llm\.venv) and the terminal agent's packages (agent\node_modules, reinstalled by Ember-Terminal.cmd).
$Venvs = @((Join-Path $Repo '.venv-pc'), (Join-Path $Repo 'llm\.venv'), (Join-Path $Repo 'agent\node_modules'))
$PipCache = Join-Path $env:LOCALAPPDATA 'pip\Cache'
$EmberLocal = Join-Path $env:LOCALAPPDATA 'ember'
$HfHub = Join-Path $env:USERPROFILE '.cache\huggingface\hub'
$HfEntries = @()
if (Test-Path -LiteralPath $HfHub) {
    # Only what an Ember build downloads: the Qwen3.5 base models and hub kernels transformers fetched.
    $HfEntries = @(Get-ChildItem -LiteralPath $HfHub -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like 'models--Qwen--Qwen3.5-*' -or $_.Name -like 'kernels--kernels-community--*' })
}

Say ''
Say 'Ember clean-up'
Say "Ember folder: $Repo"
Say ''

if (Test-BuildRunning) {
    Say 'An Ember build is running right now. Let it finish (and upload), then run this again.'
    Wait-Close
    exit 1
}

$sizeModels = (Size-Bytes $Models) + (Size-Bytes $Output)
$sizeData = Size-Bytes $Data
$sizeVenv = [double]0
foreach ($v in $Venvs) { $sizeVenv += Size-Bytes $v }
$sizeCache = [double](Size-Bytes $PipCache)
foreach ($d in $HfEntries) { $sizeCache += Size-Bytes $d.FullName }
Say ('  Models and training files:  {0}' -f (GB $sizeModels))
Say ('  Training data:              {0}' -f (GB $sizeData))
Say ('  Python packages:            {0}' -f (GB $sizeVenv))
Say ('  Download caches:            {0}' -f (GB $sizeCache))
Say ''

# Built models (output\<size>\*.gguf) that are not on GitHub Releases yet would be lost.
$notUploaded = @()
$built = @()
if (Test-Path -LiteralPath $Output) {
    $built = @(Get-ChildItem -LiteralPath $Output -Directory -ErrorAction SilentlyContinue |
        Where-Object { @(Get-ChildItem -LiteralPath $_.FullName -Filter '*.gguf' -File -ErrorAction SilentlyContinue).Count -gt 0 })
}
if ($built.Count -gt 0) {
    $tags = @()
    $checked = $false
    if (Get-Command $GhCmd -ErrorAction SilentlyContinue) {
        $tags = @(& $GhCmd release list --repo $GitHubRepo --limit 100 --json tagName,isDraft --jq '.[] | select(.isDraft | not) | .tagName' 2>$null)
        $checked = ($LASTEXITCODE -eq 0)
    }
    foreach ($b in $built) {
        $name = if ($b.Name -eq 'ember') { 'ember' } else { "ember-$($b.Name)" }
        $pattern = '^' + [regex]::Escape($name) + '-\d{8}$'
        $uploaded = $checked -and (@($tags | Where-Object { $_ -match $pattern }).Count -gt 0)
        $state = if (-not $checked) { 'built (could not check GitHub)' } elseif ($uploaded) { 'built, on GitHub Releases' } else { 'built, NOT on GitHub Releases yet' }
        Say ('  {0,-11} {1}' -f $name, $state)
        if (-not $uploaded) { $notUploaded += $name }
    }
    Say ''
}
if ($notUploaded.Count -gt 0) {
    Say ('Not confirmed on GitHub: ' + ($notUploaded -join ', ') + '. Removing them means building them again.')
    Say 'To upload first, run that size''s .cmd file again and answer y at the end (the build is not repeated).'
    if (-not (Ask-YesNo 'Remove them anyway?')) { Say 'Nothing removed.'; Wait-Close; exit 0 }
}

if ($BetweenSizes) {
    if (-not (Ask-YesNo 'Remove the finished models and training files, keeping the data and packages for the next size?')) {
        Say 'Nothing removed.'; Wait-Close; exit 0
    }
    Remove-Folder $Models
    Remove-Folder $Output
    Say ''
    Say 'Done. The data and Python packages are kept, so the next size starts without re-downloading them.'
    Wait-Close
    exit 0
}

$total = $sizeModels + $sizeData + $sizeVenv + $sizeCache
$ollamaModels = @()
if (Get-Command $OllamaCmd -ErrorAction SilentlyContinue) {
    # The Ember models, plus the plain Qwen3.5 models a build pulled only to score Ember against. Any other
    # Ollama model (for example nomic-embed-text or llama) is left alone.
    $ollamaModels = @(& $OllamaCmd list 2>$null |
        Select-String -Pattern '^(ember(?:-mini|-pro|-max)?(?::\S+)?|qwen3\.5:(?:0\.8b|2b|4b|9b))\s' |
        ForEach-Object { $_.Matches[0].Groups[1].Value })
}
Say 'This removes everything Ember put on this PC: models, training data, Python packages and download caches.'
if ($ollamaModels.Count -gt 0) { Say ('It also removes these Ollama models (' + ($ollamaModels -join ', ') + '): the Ember models stay downloadable from GitHub, and the plain Qwen3.5 ones were only used to score Ember.') }
Say 'Python, git, the GitHub CLI and Ollama stay installed.'
if (-not (Ask-YesNo ('Free about {0} now?' -f (GB $total)))) { Say 'Nothing removed.'; Wait-Close; exit 0 }

Remove-Folder $Models
Remove-Folder $Output
Remove-Folder $Data
foreach ($v in $Venvs) { Remove-Folder $v }
Remove-Folder $PipCache
Remove-Folder $EmberLocal
foreach ($d in $HfEntries) { Remove-Folder $d.FullName }
foreach ($m in $ollamaModels) { & $OllamaCmd rm $m | Out-Null; Say "  removed Ollama model $m" }

Say ''
Say ('Done: about {0} freed.' -f (GB $total))
Say "Only the Ember scripts are left, in $Repo (a few MB)."
if (Ask-YesNo 'Delete that folder too?') {
    # A folder cannot be deleted while a window runs from it, so a hidden cmd keeps trying for a minute
    # after this window closes.
    $target = (Resolve-Path -LiteralPath $Repo).Path
    Set-Location -LiteralPath $env:TEMP
    $loop = "for /l %i in (1,1,30) do @(ping -n 3 127.0.0.1 >nul & if exist `"$target`" rmdir /s /q `"$target`")"
    Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $loop -WorkingDirectory $env:TEMP -WindowStyle Hidden
    Say 'The folder is deleted a few seconds after this window closes.'
}
Wait-Close
