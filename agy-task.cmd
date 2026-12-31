@echo off
setlocal DisableDelayedExpansion
node "%~dp0client\local.mjs" agy --legacy-cmd %*
exit /b %errorlevel%
