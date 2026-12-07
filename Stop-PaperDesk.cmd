@echo off
setlocal
where node >nul 2>&1
if errorlevel 1 (
  echo PaperDesk requires Node.js 22 or newer.
  exit /b 1
)
node "%~dp0launch.cjs" --stop %*
exit /b %errorlevel%
