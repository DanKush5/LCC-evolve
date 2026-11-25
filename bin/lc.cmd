@echo off
setlocal
where node >nul 2>nul
if not errorlevel 1 goto run
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>nul
if not errorlevel 1 goto run
if exist "%~dp0..\state\node-path.txt" for /f "usebackq delims=" %%N in ("%~dp0..\state\node-path.txt") do set "PATH=%%~dpN;%PATH%"
:run
node "%~dp0lc.mjs" %*
exit /b %errorlevel%
