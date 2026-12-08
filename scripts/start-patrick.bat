@echo off
setlocal DisableDelayedExpansion
set "PATRICK_EXIT_CODE=1"
set "PATRICK_PROFILE=local"
set "PATRICK_AUTO_PORT=1"
set "PATRICK_NODE=node.exe"
if exist "%~dp0server.mjs" goto portable

pushd "%~dp0.." || goto failed
if not exist "scripts\install-deps.mjs" goto done
"%PATRICK_NODE%" -e "require('node:sqlite')" >nul 2>&1
if errorlevel 1 goto done
if not exist "node_modules\.package-lock.json" goto install_deps
if not exist "apps\web\dist\index.html" goto install_deps
goto start_source

:install_deps
rem npm is a .cmd on Windows; invoke it here instead of spawning it from Node.
call npm ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund
if errorlevel 1 goto done
"%PATRICK_NODE%" scripts\install-deps.mjs --skip-npm --skip-hub --rebuild
if errorlevel 1 goto done

:start_source
if not exist "scripts\patrick-cli.mjs" goto npm_start
"%PATRICK_NODE%" scripts\patrick-cli.mjs start --open --no-auto-install
set "PATRICK_EXIT_CODE=%ERRORLEVEL%"
goto done

:npm_start
call npm start -- --open
set "PATRICK_EXIT_CODE=%ERRORLEVEL%"
goto done

:portable
pushd "%~dp0" || goto failed
if not exist "%~dp0node\node.exe" goto check_portable_node
"%~dp0node\node.exe" -e "require('node:sqlite')" >nul 2>&1
if not errorlevel 1 set "PATRICK_NODE=%~dp0node\node.exe"
:check_portable_node
"%PATRICK_NODE%" -e "require('node:sqlite')" >nul 2>&1
if errorlevel 1 goto done
if not exist "scripts\patrick-cli.mjs" goto standalone_server
"%PATRICK_NODE%" scripts\patrick-cli.mjs start --open --no-auto-install
set "PATRICK_EXIT_CODE=%ERRORLEVEL%"
goto done

:standalone_server
if not defined PATRICK_WEB_DIST set "PATRICK_WEB_DIST=%CD%\web\dist"
"%PATRICK_NODE%" server.mjs
set "PATRICK_EXIT_CODE=%ERRORLEVEL%"

:done
popd
if "%PATRICK_EXIT_CODE%"=="0" exit /b 0

:failed
echo PAtrick could not start. Check the output above, or install Node.js 26.13 and try again.
pause
exit /b %PATRICK_EXIT_CODE%
