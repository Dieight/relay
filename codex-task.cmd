@echo off
setlocal DisableDelayedExpansion
node "%~dp0client\local.mjs" codex --legacy-cmd %*
exit /b %errorlevel%
