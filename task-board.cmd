@echo off
setlocal DisableDelayedExpansion
node "%~dp0client\admin.mjs" %*
if errorlevel 1 (
  if "%~1"=="" pause
  exit /b 1
)
exit /b 0
