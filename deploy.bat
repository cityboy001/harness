@echo off
setlocal
call :check_node
if not errorlevel 1 goto run
if defined NVM_SYMLINK call :try_node "%NVM_SYMLINK%"
if not errorlevel 1 goto run
if defined NVM_HOME for /d %%D in ("%NVM_HOME%\v*") do (
    call :try_node "%%~fD"
    if not errorlevel 1 goto run
)
echo Node.js 24.15.0 or newer with npm is required. Install Node.js or activate it with nvm. 1>&2
set "deploy_status=1"
goto finish

:run
if not exist "%~dp0deploy\node_modules\ssh2\package.json" goto install
if not exist "%~dp0deploy\node_modules\tar\package.json" goto install
goto deploy

:install
call npm.cmd ci --prefix "%~dp0deploy"
set "deploy_status=%ERRORLEVEL%"
if not "%deploy_status%"=="0" goto finish

:deploy
node "%~dp0deploy\deploy.mjs" --auto-bind --skip-tests %*
set "deploy_status=%ERRORLEVEL%"

:finish
if "%~1"=="" pause
exit /b %deploy_status%

:try_node
if not exist "%~1\node.exe" exit /b 1
if not exist "%~1\npm.cmd" exit /b 1
set "prior_path=%PATH%"
set "PATH=%~1;%PATH%"
call :check_node
if not errorlevel 1 exit /b 0
set "PATH=%prior_path%"
exit /b 1

:check_node
where.exe /q npm.cmd
if errorlevel 1 exit /b 1
node -e "const [major,minor]=process.versions.node.split('.').map(Number); process.exit(major > 24 || (major === 24 && minor >= 15) ? 0 : 1)" >nul 2>&1
exit /b %ERRORLEVEL%
