@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
set "PATH=%~dp0resources\app\mingit\cmd;%PATH%"
"%~dp0Tina Self Evolution.exe" "%~dp0resources\app\scripts\swarm.mjs" %*
exit /b %ERRORLEVEL%
