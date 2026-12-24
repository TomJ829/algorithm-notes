@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
set "NEED_INSTALL="
if not exist node_modules set "NEED_INSTALL=1"
rem After an update, a newly added package may be missing.
if not defined NEED_INSTALL call npm ls --depth=0 >nul 2>nul || set "NEED_INSTALL=1"
if defined NEED_INSTALL (
  echo Installing packages. Please wait...
  call npm install
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
if not exist .env copy .env.example .env >nul
rem Open the port written in .env (default 3000). If it is already in use, server.js explains what to do.
set "APP_PORT=3000"
for /f "tokens=2 delims== " %%p in ('findstr /B /C:"PORT=" .env 2^>nul') do set "APP_PORT=%%p"
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:%APP_PORT%"
call npm start
pause
