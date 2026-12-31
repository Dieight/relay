@echo off
setlocal DisableDelayedExpansion
node "%~dp0client\local.mjs" dot --legacy-cmd %*
exit /b %errorlevel%
