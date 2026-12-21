@echo off
rem Builds the pro size of Ember on this PC (NVIDIA GPU). Safe to run again: it continues where it stopped.
rem Add -Full after the file name in a terminal for the full build, e.g.  .\Ember-Pro.cmd -Full
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-and-run.ps1" -Size pro %*
echo.
pause
