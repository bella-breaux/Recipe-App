@echo off
title The Recipe Box
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js isn't installed. Download and install it from https://nodejs.org
  echo then double-click this file again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Setting up The Recipe Box for the first time - this can take a minute...
  call npm install
  if errorlevel 1 (
    echo.
    echo Something went wrong installing dependencies. Check the messages above.
    pause
    exit /b 1
  )
  echo.
)

if not exist ".env" (
  copy ".env.example" ".env" >nul
  echo Created a .env file with default settings - edit it in this folder if you
  echo want to change which Ollama model is used.
  echo.
)

echo Starting The Recipe Box...
echo Keep this window open while you use the app. Close it to stop the server.
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3000"
node server.js

echo.
echo The Recipe Box has stopped.
pause
