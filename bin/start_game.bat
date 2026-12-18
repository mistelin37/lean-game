@echo off
rem LEAN GAME launcher (backup). Runs the Node server from the project src directory.
setlocal
cd /d "%~dp0.."
where node >nul 2>nul
if errorlevel 1 (
  echo [error] Node.js was not found in PATH.
  echo Install Node.js from https://nodejs.org and try again.
  pause
  exit /b 1
)
node --use-system-ca "%~dp0..\src\server.js" %*

endlocal
pause