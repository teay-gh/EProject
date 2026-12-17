@echo off
setlocal
set BASE=%~dp0code-server
if not exist "%BASE%\out\node\entry.js" (
  echo [EProject] vendor/ide/code-server missing. Run scripts/prepare-vscodium.js after placing code-server.
  exit /b 1
)
rem Official code-server releases bundle Node 24 (code-server\lib\node.exe); prefer it
rem so no system Node.js is required. Local npm hosts without that file fall back to node in PATH.
if exist "%BASE%\lib\node.exe" (
  "%BASE%\lib\node.exe" "%BASE%\out\node\entry.js" %*
  exit /b %ERRORLEVEL%
)
where node >nul 2>nul
if errorlevel 1 (
  echo [EProject] Node.js is required once to launch the embedded code-server host.
  exit /b 1
)
node "%BASE%\out\node\entry.js" %*
