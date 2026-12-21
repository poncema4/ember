@echo off
rem Gives back the disk space the Ember builds used, once the models are on GitHub Releases.
rem Python, git, the GitHub CLI and Ollama are never removed.
rem Runs from %TEMP% so the Ember folder itself can be deleted at the end if you choose to.
setlocal
cd /d "%TEMP%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Clean-Up.ps1" %*
exit /b
