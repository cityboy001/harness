@echo off
setlocal
node "%~dp0deploy\deploy.mjs" --auto-bind --skip-tests %*
set "deploy_status=%ERRORLEVEL%"
if "%~1"=="" pause
exit /b %deploy_status%
