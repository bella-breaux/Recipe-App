@echo off
rem Creates a "The Recipe Box" shortcut on your Desktop with the cherry blossom icon.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$d=(Get-Location).Path; $s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Desktop')+'\The Recipe Box.lnk');" ^
  "$s.TargetPath=$d+'\start-recipe-box.bat'; $s.WorkingDirectory=$d; $s.IconLocation=$d+'\assets\RecipeBox.ico';" ^
  "$s.WindowStyle=7; $s.Description='The Recipe Box'; $s.Save()"
if errorlevel 1 (
  echo Couldn't create the shortcut.
) else (
  echo Done! Look for "The Recipe Box" on your Desktop. Right-click it to pin to the taskbar or Start.
)
pause
