@echo off
setlocal EnableDelayedExpansion
rem NOTE: keep this file pure ASCII. cmd.exe parses .bat in the OEM codepage
rem (GBK on this machine); UTF-8 Chinese comments break line parsing.
rem
rem Electron lookup order: %EPROJECT_ELECTRON% -> <app>\node_modules\electron\dist\electron.exe
rem   -> <parent>\node_modules\electron\dist\electron.exe -> PATH.
rem If missing, tools\get-electron.ps1 downloads the prebuilt Electron zip
rem (npmmirror first, official GitHub release fallback; no Node/npm required).
rem npm install is only a fallback when the downloader script is missing.
set "LOG=%~dp0start.log"
echo [%date% %time%] === start.bat begin === > "%LOG%"

rem APP = this directory, full path, no trailing backslash
rem (a trailing backslash before the closing quote would escape it)
for %%I in ("%~dp0.") do set "APP=%%~fI"
echo [%date% %time%] APP=%APP% >> "%LOG%"
set "CACHE=%APP%\_install_cache"

rem ---------- Electron runtime ----------
set "ELECTRON="
if defined EPROJECT_ELECTRON if exist "%EPROJECT_ELECTRON%" set "ELECTRON=%EPROJECT_ELECTRON%"
if not defined ELECTRON if exist "%APP%\node_modules\electron\dist\electron.exe" set "ELECTRON=%APP%\node_modules\electron\dist\electron.exe"
if not defined ELECTRON if exist "%APP%\..\node_modules\electron\dist\electron.exe" set "ELECTRON=%APP%\..\node_modules\electron\dist\electron.exe"
if not defined ELECTRON for %%I in (electron.exe) do if exist "%%~$PATH:I" set "ELECTRON=%%~$PATH:I"
if defined ELECTRON goto :electron_ready

echo [%date% %time%] electron.exe NOT FOUND, installing... >> "%LOG%"
echo   [EProject] Electron runtime missing, installing...
echo   [EProject] first run needs network, about 100-300 MB
if not exist "%CACHE%" mkdir "%CACHE%"
rem ignore machine-level mirror vars: tools\get-electron.ps1 uses its own source list
set "ELECTRON_MIRROR="
set "ELECTRON_BUILDER_BINARIES_MIRROR="
set "electron_config_cache=%CACHE%\electron"

if not exist "%APP%\tools\get-electron.ps1" goto :install_via_npm
echo   [EProject] fetching Electron binary, npmmirror first, official as fallback...
call powershell -NoProfile -ExecutionPolicy Bypass -File "%APP%\tools\get-electron.ps1" -AppDir "%APP%"
echo [%date% %time%] downloader exit code !errorlevel! >> "%LOG%"
goto :install_done

:install_via_npm
echo   [EProject] tools\get-electron.ps1 not found, falling back to npm...
where npm >nul 2>nul
if errorlevel 1 goto :no_npm
pushd "%APP%"
call npm install --no-audit --no-fund --cache "%CACHE%\npm"
popd
if exist "%APP%\node_modules\electron\dist\electron.exe" goto :install_done
if exist "%APP%\node_modules\electron\install.js" (
  call node "%APP%\node_modules\electron\install.js"
  echo [%date% %time%] install.js exit code !errorlevel! >> "%LOG%"
)

:install_done
if exist "%APP%\node_modules\electron\dist\electron.exe" set "ELECTRON=%APP%\node_modules\electron\dist\electron.exe"
if exist "%CACHE%" rmdir /s /q "%CACHE%"
if defined ELECTRON goto :electron_ready

echo   [x] Electron install failed
echo       expected: %APP%\node_modules\electron\dist\electron.exe
echo       check the network or proxy, then run this script again
pause
exit /b 3

:no_npm
echo   [x] neither tools\get-electron.ps1 nor Node.js / npm is available
echo       Restore tools\get-electron.ps1 from the repository, or
echo       install Node.js LTS: https://nodejs.org/en/download
if exist "%CACHE%" rmdir /s /q "%CACHE%"
pause
exit /b 3

:electron_ready
echo [%date% %time%] electron.exe found >> "%LOG%"
echo [%date% %time%] ELECTRON=%ELECTRON% >> "%LOG%"

rem ---------- code-server 4.138.0 offline host ----------
if exist "%APP%\vendor\ide\code-server\out\node\entry.js" goto :codeserver_ready
echo [%date% %time%] code-server missing, installing... >> "%LOG%"
echo   [EProject] code-server 4.138.0 missing, installing...
echo   [EProject] first run needs network, about 217 MB
if not exist "%APP%\tools\get-code-server.ps1" goto :codeserver_fail
call powershell -NoProfile -ExecutionPolicy Bypass -File "%APP%\tools\get-code-server.ps1" -AppDir "%APP%"
echo [%date% %time%] code-server downloader exit code !errorlevel! >> "%LOG%"
if exist "%APP%\vendor\ide\code-server\out\node\entry.js" goto :codeserver_ready
:codeserver_fail
echo   [x] code-server install failed
echo       expected: %APP%\vendor\ide\code-server\out\node\entry.js
echo       check the network or proxy, or put code-server-4.138.0-windows-amd64.tar.gz next to start.bat
pause
exit /b 4
:codeserver_ready
echo [%date% %time%] code-server found >> "%LOG%"
rem Official releases bundle Node 24 in code-server\lib\node.exe; without it a system node is needed.
if exist "%APP%\vendor\ide\code-server\lib\node.exe" goto :node_ready
where node >nul 2>nul
if errorlevel 1 echo   [EProject] warning: Node.js 24 not found; software pane may need code-server with bundled lib\node.exe
:node_ready

rem Electron hosts (e.g. WorkBuddy) inject ELECTRON_RUN_AS_NODE=1, which turns
rem electron.exe into plain Node (Cannot find module 'electron'). Clear it.
rem If it was injected we are in such a host, where the GPU child process also
rem crashes (GPU process isn't usable) -> add GPU safety flags.
set "EXTRA="
if defined ELECTRON_RUN_AS_NODE (
  set "EXTRA=--no-sandbox --disable-gpu --in-process-gpu --disable-gpu-sandbox"
  echo [%date% %time%] ERAN was defined, adding GPU safety flags >> "%LOG%"
)
set "ELECTRON_RUN_AS_NODE="
echo [%date% %time%] launching "%ELECTRON%" %EXTRA% "%APP%" >> "%LOG%"

start "" "%ELECTRON%" %EXTRA% "%APP%"
echo [%date% %time%] start rc=%ERRORLEVEL% === end === >> "%LOG%"
