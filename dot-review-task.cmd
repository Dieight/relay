@echo off
setlocal DisableDelayedExpansion
node "%~dp0client\local.mjs" dot-review %*
exit /b %errorlevel%
