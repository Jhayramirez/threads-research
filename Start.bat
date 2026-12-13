@echo off
rem Double-click on Windows: installs what's missing, opens the Brave scraping window and the dashboard.
setlocal EnableExtensions
title IG Scraper
cd /d "%~dp0"

echo ==^> Checking Node.js
where node >nul 2>nul && goto :node_ok
echo Node.js not found. Installing with winget...
winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
set "PATH=%PATH%;%ProgramFiles%\nodejs"
where node >nul 2>nul || goto :no_node
:node_ok

echo ==^> Checking packages
if exist "node_modules\playwright-core" if exist "node_modules\gender-detection-from-name" goto :deps_ok
call npm install || goto :npm_fail
:deps_ok

echo ==^> Checking Brave
call :find_brave && goto :brave_found
echo Brave not found. Installing with winget...
winget install -e --id Brave.Brave --accept-source-agreements --accept-package-agreements
call :find_brave || goto :no_brave
:brave_found

curl -s http://localhost:9222/json/version >nul 2>nul && goto :brave_ready
echo ==^> Opening the Brave scraping window
start "" "%BRAVE%" --remote-debugging-port=9222 --user-data-dir="%~dp0brave-profile" --no-first-run --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows https://www.instagram.com/
set /a tries=0
:wait_brave
curl -s http://localhost:9222/json/version >nul 2>nul && goto :brave_ready
set /a tries+=1
if %tries% geq 30 goto :brave_fail
timeout /t 1 /nobreak >nul
goto :wait_brave
:brave_ready

if not exist logs mkdir logs
curl -s http://localhost:4545/api/batch >nul 2>nul && goto :dash_ready
echo ==^> Starting the dashboard
rem Detached and hidden, so closing this window doesn't stop the dashboard.
node -e "const fs=require('fs');const o=fs.openSync('logs/dashboard.log','a');require('child_process').spawn(process.execPath,['dashboard.mjs'],{detached:true,stdio:['ignore',o,o],windowsHide:true}).unref()"
set /a tries=0
:wait_dash
curl -s http://localhost:4545/api/batch >nul 2>nul && goto :dash_ready
set /a tries+=1
if %tries% geq 20 goto :dash_fail
timeout /t 1 /nobreak >nul
goto :wait_dash
:dash_ready

start "" http://localhost:4545
echo.
echo Ready. Dashboard: http://localhost:4545
echo Log in to Instagram in the Brave window if it asks.
echo You can close this window; the dashboard keeps running.
timeout /t 15 >nul
exit /b 0

:find_brave
set "BRAVE=%ProgramFiles%\BraveSoftware\Brave-Browser\Application\brave.exe"
if exist "%BRAVE%" exit /b 0
set "BRAVE=%ProgramFiles(x86)%\BraveSoftware\Brave-Browser\Application\brave.exe"
if exist "%BRAVE%" exit /b 0
set "BRAVE=%LocalAppData%\BraveSoftware\Brave-Browser\Application\brave.exe"
if exist "%BRAVE%" exit /b 0
exit /b 1

:no_node
echo Node.js is still missing. Install the LTS version from nodejs.org, then run Start.bat again.
start "" https://nodejs.org/en/download
pause
exit /b 1

:npm_fail
echo npm install failed. Check your internet connection and run Start.bat again.
pause
exit /b 1

:no_brave
echo Brave is still missing. Install it from brave.com, then run Start.bat again.
start "" https://brave.com/download/
pause
exit /b 1

:brave_fail
echo Brave did not open with remote debugging on port 9222. Close all Brave windows and run Start.bat again.
pause
exit /b 1

:dash_fail
echo The dashboard did not start. See logs\dashboard.log
pause
exit /b 1
