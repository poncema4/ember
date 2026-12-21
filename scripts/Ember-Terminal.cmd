@echo off
rem Starts the Ember terminal agent. Double-click it, or run it in a terminal with agent flags, e.g.
rem   scripts\Ember-Terminal.cmd --setup
rem Checks Node.js and Ollama (asks before installing anything), installs the agent's packages once,
rem then starts Ember in this window. No admin rights needed.
setlocal
rem The folder you started in, so a relative --cwd is read from there (see Ember-Terminal.ps1).
set "EMBER_START_DIR=%CD%"
cd /d "%~dp0.."
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Ember-Terminal.ps1" %*
if errorlevel 1 (
  echo.
  pause
)
exit /b
