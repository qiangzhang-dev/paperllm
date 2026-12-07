@echo off
setlocal
node "%~dp0upgrade.cjs" %*
if errorlevel 1 pause
