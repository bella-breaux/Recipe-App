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

call :ensure_ollama

echo Starting The Recipe Box...
echo Keep this window open while you use the app. Close it to stop the server.
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3000"
node server.js

echo.
echo The Recipe Box has stopped.
pause
exit /b 0

:ensure_ollama
rem Make sure Ollama (the AI) is running; start it if it isn't.
set "OLLAMA_HOST_URL=http://localhost:11434"
if exist ".env" (
  for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
    if /i "%%A"=="OLLAMA_URL" if not "%%B"=="" set "OLLAMA_HOST_URL=%%B"
  )
)
curl -s -m 2 -o nul "%OLLAMA_HOST_URL%/api/tags"
if not errorlevel 1 exit /b 0
where ollama >nul 2>nul
if errorlevel 1 goto no_ollama
echo Ollama isn't running - starting it...
rem Listen on this computer only, even if an OLLAMA_HOST setting points at an old Wi-Fi address.
start "Ollama" /min cmd /c "set OLLAMA_HOST=127.0.0.1:11434&& ollama serve"
set /a tries=0
:wait_ollama
timeout /t 1 /nobreak >nul
curl -s -m 2 -o nul "%OLLAMA_HOST_URL%/api/tags"
if not errorlevel 1 goto ollama_ready
set /a tries+=1
if %tries% lss 15 goto wait_ollama
echo Ollama is taking a while to start - the app will open anyway.
echo.
exit /b 0
:ollama_ready
echo Ollama is ready.
echo.
exit /b 0
:no_ollama
echo Ollama isn't installed or isn't on your PATH - AI features will be off.
echo Get it at https://ollama.com (adding recipes by hand still works).
echo.
exit /b 0
