# Ember clean-up: frees the disk space a PC build used, after the model is on GitHub Releases.
# Python, git, the GitHub CLI and Ollama are never removed.
$ErrorActionPreference = 'Stop'
$Repo = Split-Path -Parent $PSScriptRoot

function Say([string]$Text) { Write-Host $Text }
function Ask-YesNo([string]$Question) {
    $a = Read-Host "$Question [y/N]"
    return ($a -match '^\s*[yY]')
}
function Size-GB([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return 0 }
    $s = (Get-ChildItem -LiteralPath $Path -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
    return [math]::Round(($s / 1GB), 1)
}
function Remove-Folder([string]$Path) {
    if (Test-Path -LiteralPath $Path) {
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $Path) { Say "  could not remove everything in $Path (a file may be in use); close other windows and run this again" }
        else { Say "  removed $Path" }
    }
}

$Models = Join-Path $Repo 'models'
$Output = Join-Path $Repo 'output'
$Data = Join-Path $Repo 'data'
$Venv = Join-Path $Repo '.venv-pc'
$PipCache = Join-Path $env:LOCALAPPDATA 'pip\Cache'
$HfHub = Join-Path $env:USERPROFILE '.cache\huggingface\hub'
$HfQwen = @()
if (Test-Path -LiteralPath $HfHub) { $HfQwen = @(Get-ChildItem -LiteralPath $HfHub -Directory -Filter 'models--Qwen--Qwen3.5-*' -ErrorAction SilentlyContinue) }

Say ''
Say 'Ember clean-up'
Say "Ember folder: $Repo"
Say ''
Say ("  Models and training files (models, output): {0} GB" -f ((Size-GB $Models) + (Size-GB $Output)))
Say ("  Training data (data):                      {0} GB" -f (Size-GB $Data))
Say ("  Python packages (.venv-pc):                {0} GB" -f (Size-GB $Venv))
Say ("  Download caches (pip, Hugging Face):       {0} GB" -f ((Size-GB $PipCache) + (($HfQwen | ForEach-Object { Size-GB $_.FullName }) | Measure-Object -Sum).Sum))
Say ''
Say 'Only clean up after the model is uploaded to GitHub Releases (the build asks about that at the end).'
Say ''
Say '  1  Between sizes (only if the disk is getting full): remove models and training files, keep data and packages'
Say '  2  All done:      remove everything Ember put on this PC (Python, git, GitHub CLI and Ollama stay)'
Say '  3  Cancel'
$choice = Read-Host 'Choose 1, 2 or 3'

if ($choice -eq '1') {
    Remove-Folder $Models
    Remove-Folder $Output
} elseif ($choice -eq '2') {
    if (-not (Ask-YesNo 'This removes all Ember build files, data and packages from this PC. Continue?')) { Say 'Nothing removed.'; exit 0 }
    Remove-Folder $Models
    Remove-Folder $Output
    Remove-Folder $Data
    Remove-Folder $Venv
    Remove-Folder $PipCache
    foreach ($d in $HfQwen) { Remove-Folder $d.FullName }
    if (Get-Command 'ollama' -ErrorAction SilentlyContinue) {
        $installed = @(& ollama list 2>$null | Select-String -Pattern '^(ember[a-z-]*):' | ForEach-Object { $_.Matches[0].Groups[1].Value })
        if ($installed.Count -gt 0 -and (Ask-YesNo ("Also remove the Ember models from Ollama on this PC (" + ($installed -join ', ') + ")? They stay downloadable from GitHub."))) {
            foreach ($m in $installed) { & ollama rm $m | Out-Null; Say "  removed Ollama model $m" }
        }
    }
    Say ''
    Say "Done. You can also delete the folder $Repo itself (right-click > Delete) if you no longer need the scripts."
} else {
    Say 'Nothing removed.'
    exit 0
}
Say ''
Say 'Clean-up finished.'
