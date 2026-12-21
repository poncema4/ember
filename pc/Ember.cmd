@echo off
rem Builds the ember size of Ember on this PC (NVIDIA GPU). Safe to run again: it continues where it stopped.
rem Add -Full after the file name in a terminal for the full build, e.g.  .\Ember.cmd -Full
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-and-run.ps1" -Size ember %*
echo.
pause
