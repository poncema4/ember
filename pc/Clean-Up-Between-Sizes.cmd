@echo off
rem Between two sizes, when the disk is getting full: frees the finished build (models, output), the download
rem caches and the Ollama models of finished sizes, and keeps the training data and Python packages for the next size.
rem Run it only after the finished size is uploaded to GitHub Releases.
setlocal
cd /d "%TEMP%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Clean-Up.ps1" -BetweenSizes %*
exit /b
