@echo off
rem Frees the disk space an Ember build used, after the model is uploaded to GitHub Releases.
rem Python, git, the GitHub CLI and Ollama are never removed.
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Clean-Up.ps1"
echo.
pause
