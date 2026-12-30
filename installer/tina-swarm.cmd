@echo off
setlocal DisableDelayedExpansion
set "TINA_ID="
set "TINA_EXE="
set /p TINA_ID=<"%~dp0resources\app\tina-product"
setlocal EnableDelayedExpansion
if "!TINA_ID!"=="io.github.rtmhjx.tina-self-evolution" set "TINA_EXE=Tina Self Evolution.exe"
if "!TINA_ID!"=="io.github.rtmhjx.tina-learning" set "TINA_EXE=Tina Learning.exe"
if "!TINA_ID!"=="io.github.rtmhjx.tina-personal" set "TINA_EXE=Tina Personal.exe"
if not defined TINA_EXE exit /b 2
setlocal DisableDelayedExpansion
set "ELECTRON_RUN_AS_NODE=1"
set "PATH=%~dp0resources\app\mingit\cmd;%PATH%"
"%~dp0%TINA_EXE%" "%~dp0resources\app\scripts\swarm.mjs" %*
exit /b %ERRORLEVEL%
