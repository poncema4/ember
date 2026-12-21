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
set "EMBER_CODE=%ERRORLEVEL%"
rem Double-clicked (no arguments): keep the window open after a failure so the message can be read
rem ("Press any key to continue"). Run from a terminal with arguments, such as a one-shot
rem "/check ..." whose exit code says safe (0), unsafe (1) or error (2), it never waits for a key.
if "%~1"=="" if not "%EMBER_CODE%"=="0" (
  echo.
  pause
)
exit /b %EMBER_CODE%
