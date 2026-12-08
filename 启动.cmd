@echo off
chcp 936 >nul
cd /d "%~dp0"

REM ============================================================
REM  TencentADP2API - Tencent ADP -> OpenAI compatible proxy
REM  Double-click to start. Put your settings in config.txt.
REM ============================================================

set "CFG="
if exist "config.txt" set "CFG=config.txt"
if "%CFG%"=="" if exist "config.ini" set "CFG=config.ini"
if "%CFG%"=="" if exist "config.cfg" set "CFG=config.cfg"
if "%CFG%"=="" if exist ".env" set "CFG=.env"

if "%CFG%"=="" if "%ADP_APPKEY%"=="" if "%ADP_MODELS%"=="" (
  if exist "config.example" (
    copy /y "config.example" "config.txt" >nul
    echo.
    echo  Created config.txt from config.example.
    echo  Open config.txt with Notepad, fill in model=AppKey under [models], save, then run again.
    echo  See README - How to get AppKey.
    echo.
    pause
    exit /b 1
  )
)

REM --- defaults (overridden by config file if present) ---
if "%NODE%"=="" set "NODE=node"
if "%PORT%"=="" set "PORT=8848"
if "%COPY_MODE%"=="" set "COPY_MODE=session"

REM --- load only launcher display/runtime keys from config file (Node parses [models] directly) ---
if not "%CFG%"=="" (
  for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%CFG%") do (
    if /i "%%A"=="NODE" if not "%%B"=="" set "NODE=%%~B"
    if /i "%%A"=="PORT" if not "%%B"=="" set "PORT=%%~B"
    if /i "%%A"=="COPY_MODE" if not "%%B"=="" set "COPY_MODE=%%~B"
  )
)

echo.
echo  TencentADP2API starting...
if not "%CFG%"=="" echo    config  : %CFG%
echo    endpoint: http://127.0.0.1:%PORT%/v1
echo    health  : http://127.0.0.1:%PORT%/healthz
echo    context : %COPY_MODE%
echo.
echo  keep this window open. closing it stops the proxy.
echo.

"%NODE%" tencent-adp-2api.mjs

echo.
echo proxy exited. press any key to close.
pause >nul
