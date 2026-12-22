# Ember clean-up: gives back all the disk space the PC builds used, once the models are on GitHub Releases.
# One question, then everything Ember put on this PC is removed. Python, git, the GitHub CLI and
# Ollama itself are never removed.
#   Clean-Up-Everything.cmd    after the last size is uploaded: remove everything Ember put on this PC (asks once)
#   Clean-Up-Between-Sizes.cmd  (= Clean-Up.ps1 -BetweenSizes) between two sizes when the disk is tight: frees the
#                              finished build, caches and Ollama models, keeps the data and Python packages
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
# The terminal's saved API keys (%APPDATA%\ember\keys.env), removed only by the full clean-up.
$EmberRoaming = if ($env:APPDATA) { Join-Path $env:APPDATA 'ember' } else { $null }
$HfRoot = Join-Path $env:USERPROFILE '.cache\huggingface'
$HfHub = Join-Path $HfRoot 'hub'
# Every download cache an Ember build fills, and only those: pip's cache, the Hugging Face entries of the Qwen3.5
# base models and the hub kernels (with their lock folders), Hugging Face's Xet chunk cache that the base model
# downloads go through, PyTorch's compile scratch in Temp, and winget's installer downloads from the tool installs.
$CacheDirs = @($PipCache)
if (Test-Path -LiteralPath $HfHub) {
    $CacheDirs += @(Get-ChildItem -LiteralPath $HfHub -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like 'models--Qwen--Qwen3.5-*' -or $_.Name -like 'kernels--kernels-community--*' } |
        ForEach-Object { $_.FullName })
    $locks = Join-Path $HfHub '.locks'
    if (Test-Path -LiteralPath $locks) {
        $CacheDirs += @(Get-ChildItem -LiteralPath $locks -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -like 'models--Qwen--Qwen3.5-*' -or $_.Name -like 'kernels--kernels-community--*' } |
            ForEach-Object { $_.FullName })
    }
}
$CacheDirs += (Join-Path $HfRoot 'xet')
if ($env:TEMP) {
    $CacheDirs += @(Get-ChildItem -LiteralPath $env:TEMP -Directory -Filter 'torchinductor_*' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    $CacheDirs += (Join-Path $env:TEMP 'WinGet')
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
$sizeCache = [double]0
foreach ($d in $CacheDirs) { $sizeCache += Size-Bytes $d }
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

$ollamaModels = @()
if (Get-Command $OllamaCmd -ErrorAction SilentlyContinue) {
    # The Ember models, plus the plain Qwen3.5 models a build pulled only to score Ember against. Any other
    # Ollama model (for example nomic-embed-text or llama) is left alone.
    $ollamaModels = @(& $OllamaCmd list 2>$null |
        Select-String -Pattern '^(ember(?:-mini|-pro|-max)?(?::\S+)?|qwen3\.5:(?:0\.8b|2b|4b|9b))\s' |
        ForEach-Object { $_.Matches[0].Groups[1].Value })
}
if ($BetweenSizes) {
    # Frees what the next size does not reuse: the finished build's models and output, the download caches
    # and the Ollama models of finished sizes (their releases are on GitHub). The training data and the
    # Python packages stay, so the next size starts without downloading them again.
    $freed = $sizeModels + $sizeCache
    Say 'Between sizes: this removes the finished models and training files, the download caches'
    if ($ollamaModels.Count -gt 0) { Say ('and these Ollama models (' + ($ollamaModels -join ', ') + '; the Ember ones stay downloadable from GitHub).') }
    Say 'The training data and Python packages stay for the next size.'
    if (-not (Ask-YesNo ('Free about {0} now?' -f (GB $freed)))) { Say 'Nothing removed.'; Wait-Close; exit 0 }
    Remove-Folder $Models
    Remove-Folder $Output
    foreach ($d in $CacheDirs) { Remove-Folder $d }
    foreach ($m in $ollamaModels) { & $OllamaCmd rm $m | Out-Null; Say "  removed Ollama model $m" }
    Say ''
    Say ('Done: about {0} freed. Start the next size when you are ready.' -f (GB $freed))
    Wait-Close
    exit 0
}

$total = $sizeModels + $sizeData + $sizeVenv + $sizeCache
Say 'This removes everything Ember put on this PC: models, training data, Python packages, download caches'
Say 'and the Ember terminal''s saved API keys (%APPDATA%\ember).'
if ($ollamaModels.Count -gt 0) { Say ('It also removes these Ollama models (' + ($ollamaModels -join ', ') + '): the Ember models stay downloadable from GitHub, and the plain Qwen3.5 ones were only used to score Ember.') }
Say 'Python, git, the GitHub CLI and Ollama stay installed.'
if (-not (Ask-YesNo ('Free about {0} now?' -f (GB $total)))) { Say 'Nothing removed.'; Wait-Close; exit 0 }

Remove-Folder $Models
Remove-Folder $Output
Remove-Folder $Data
foreach ($v in $Venvs) { Remove-Folder $v }
Remove-Folder $EmberLocal
if ($EmberRoaming -and (Test-Path -LiteralPath $EmberRoaming)) {
    # Only the terminal's own file, then the folder if nothing else is in it.
    $keys = Join-Path $EmberRoaming 'keys.env'
    if (Test-Path -LiteralPath $keys) { Remove-Item -LiteralPath $keys -Force -ErrorAction SilentlyContinue; Say "  removed $keys" }
    if (-not @(Get-ChildItem -LiteralPath $EmberRoaming -Force -ErrorAction SilentlyContinue)) { Remove-Item -LiteralPath $EmberRoaming -Force -ErrorAction SilentlyContinue }
}
foreach ($d in $CacheDirs) { Remove-Folder $d }
# Hugging Face folders left empty by the above (nothing else used them).
foreach ($d in @($HfHub, $HfRoot)) {
    if ((Test-Path -LiteralPath $d) -and -not @(Get-ChildItem -LiteralPath $d -Force -Recurse -File -ErrorAction SilentlyContinue)) {
        Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue
    }
}
foreach ($m in $ollamaModels) { & $OllamaCmd rm $m | Out-Null; Say "  removed Ollama model $m" }
# The downloaded ZIPs of this repository (ember-main.zip, ember-main (1).zip, ...) in the Downloads folder.
$Downloads = Join-Path $env:USERPROFILE 'Downloads'
if (Test-Path -LiteralPath $Downloads) {
    foreach ($z in @(Get-ChildItem -LiteralPath $Downloads -File -Filter 'ember-main*.zip' -ErrorAction SilentlyContinue)) {
        Remove-Item -LiteralPath $z.FullName -Force -ErrorAction SilentlyContinue
        Say "  removed $($z.FullName)"
    }
}

Say ''
Say ('Done: about {0} freed.' -f (GB $total))
Say "Only the Ember scripts are left, in $Repo (a few MB)."
if (Ask-YesNo 'Delete that folder too?') {
    # A folder cannot be deleted while a window runs from it, so a hidden cmd keeps trying for a minute
    # after this window closes.
    $target = (Resolve-Path -LiteralPath $Repo).Path
    Set-Location -LiteralPath $env:TEMP
    # The ZIP extracts into an outer folder of the same name (Downloads\ember-main\ember-main); a plain rmdir of
    # the parent only succeeds when it is empty, so nothing else in it is ever removed.
    $parent = Split-Path -Parent $target
    $loop = "for /l %i in (1,1,30) do @(ping -n 3 127.0.0.1 >nul & if exist `"$target`" rmdir /s /q `"$target`")"
    if ((Split-Path -Leaf $parent) -like 'ember*') { $loop += " & rmdir `"$parent`" 2>nul" }
    Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $loop -WorkingDirectory $env:TEMP -WindowStyle Hidden
    Say 'The folder is deleted a few seconds after this window closes.'
}
Wait-Close
