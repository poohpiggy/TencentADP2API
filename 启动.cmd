@echo off
chcp 936 >nul
cd /d "%~dp0"

REM ============================================================
REM  TencentAgent2API - Tencent ADP -> OpenAI compatible proxy
REM  Double-click to start. Close the window to stop.
REM ============================================================

REM --- put your AppKey here (see README: How to get AppKey) ---
set ADP_APPKEY=

REM --- port / model name ---
set PORT=8791
set ADP_MODEL=deepseek-flash

REM --- context mode: session (server keeps history) or stateless ---
set COPY_MODE=session

REM --- node ---
set NODE=node

if "%ADP_APPKEY%"=="" (
  echo.
  echo  ADP_APPKEY is empty. Open this file with Notepad and fill it in.
  echo  See README - How to get AppKey.
  echo.
  pause
  exit /b 1
)

echo.
echo  TencentAgent2API starting...
echo    endpoint: http://127.0.0.1:%PORT%/v1
echo    health  : http://127.0.0.1:%PORT%/healthz
echo    context : %COPY_MODE%
echo.
echo  keep this window open. closing it stops the proxy.
echo.

%NODE% tencent-agent-2api.mjs

echo.
echo proxy exited. press any key to close.
pause >nul
