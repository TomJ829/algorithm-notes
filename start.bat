@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
if not exist node_modules (
  echo First run: installing packages. Please wait...
  call npm install
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
if not exist .env copy .env.example .env >nul
rem Stop the previous server (node.exe listening on 127.0.0.1:3000) so the new version can start.
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /R /C:"127\.0\.0\.1:3000 .*LISTENING"') do taskkill /F /FI "PID eq %%p" /FI "IMAGENAME eq node.exe" >nul 2>nul
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3000"
call npm start
pause
