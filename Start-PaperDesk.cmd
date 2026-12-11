@echo off
setlocal
where node >nul 2>&1
if errorlevel 1 (
  echo PaperDesk requires 64-bit Node.js 22.22 or newer with npm.
  pause
  exit /b 1
)
node "%~dp0launch.cjs" %*
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b %errorlevel%
