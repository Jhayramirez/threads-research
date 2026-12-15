@echo off
rem Double-click on Windows: stops the dashboard, checker, queue, and finder.
setlocal EnableExtensions
title Stop IG Scraper
cd /d "%~dp0"

if not exist ig-output mkdir ig-output
echo. > ig-output\checker.stop
echo. > ig-output\runner.stop
echo. > ig-output\finder.stop
echo. > ig-output\batch.stop

echo ==^> Stopping Node
taskkill /F /IM node.exe >nul 2>nul
if errorlevel 1 (
  echo No Node process was running.
) else (
  echo Node stopped.
)
timeout /t 5 >nul
exit /b 0
