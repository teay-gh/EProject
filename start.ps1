# EProject launcher (KiCad = your local install; nothing bundled)
$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

# Electron lookup: %EPROJECT_ELECTRON% -> app node_modules -> parent node_modules.
# If missing, tools\get-electron.ps1 downloads the prebuilt zip directly
# (npmmirror first, official GitHub release fallback; npm install only fallback).
$electron = $null
if ($env:EPROJECT_ELECTRON -and (Test-Path $env:EPROJECT_ELECTRON)) {
  $electron = $env:EPROJECT_ELECTRON
}
$candidates = @(
  (Join-Path $PSScriptRoot 'node_modules\electron\dist\electron.exe'),
  (Join-Path (Split-Path $PSScriptRoot -Parent) 'node_modules\electron\dist\electron.exe')
)
if (-not $electron) {
  foreach ($c in $candidates) {
    if (Test-Path $c) { $electron = $c; break }
  }
}

if (-not $electron) {
  Write-Host '[EProject] Electron runtime missing, installing... (first run needs network, ~100-300 MB)'
  $cache = Join-Path $PSScriptRoot '_install_cache'
  if (-not (Test-Path $cache)) { New-Item -ItemType Directory -Path $cache -Force | Out-Null }
  $env:ELECTRON_MIRROR = ''
  $env:ELECTRON_BUILDER_BINARIES_MIRROR = ''
  $env:electron_config_cache = Join-Path $cache 'electron'
  $downloader = Join-Path $PSScriptRoot 'tools\get-electron.ps1'
  if (Test-Path $downloader) {
    & $downloader -AppDir $PSScriptRoot
  } else {
    Write-Host '[EProject] tools\get-electron.ps1 not found, falling back to npm install...'
    Push-Location $PSScriptRoot
    try {
      npm install --no-audit --no-fund
      $installJs = Join-Path $PSScriptRoot 'node_modules\electron\install.js'
      if (-not (Test-Path $candidates[0]) -and (Test-Path $installJs)) { node $installJs }
    } finally {
      Pop-Location
    }
  }
  foreach ($c in $candidates) {
    if (Test-Path $c) { $electron = $c; break }
  }
  if (Test-Path $cache) { Remove-Item $cache -Recurse -Force -ErrorAction SilentlyContinue }
}

if (-not $electron -or -not (Test-Path $electron)) {
  Write-Host '[EProject] electron not ready. Check the network or proxy and run start again.'
  exit 1
}

# ---------- code-server 4.138.0 offline host ----------
$csEntry = Join-Path $PSScriptRoot 'vendor\ide\code-server\out\node\entry.js'
if (-not (Test-Path $csEntry)) {
  Write-Host '[EProject] code-server 4.138.0 missing, installing... (first run needs network, ~217 MB)'
  $csDownloader = Join-Path $PSScriptRoot 'tools\get-code-server.ps1'
  if (Test-Path $csDownloader) {
    & $csDownloader -AppDir $PSScriptRoot
  } else {
    Write-Host '[EProject] tools\get-code-server.ps1 not found' -ForegroundColor Yellow
  }
  if (-not (Test-Path $csEntry)) {
    Write-Host '[EProject] code-server install failed. Check network/proxy, or put code-server-4.138.0-windows-amd64.tar.gz next to start.ps1.'
    exit 1
  }
}
$csBundledNode = Join-Path $PSScriptRoot 'vendor\ide\code-server\lib\node.exe'
if (-not (Test-Path $csBundledNode)) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    Write-Host '[EProject] warning: Node.js 24 not found and bundled code-server lib\node.exe is missing; software pane may not start.' -ForegroundColor Yellow
  }
}

# Electron hosts (e.g. WorkBuddy) inject ELECTRON_RUN_AS_NODE=1, which turns
# electron.exe into plain Node (Cannot find module 'electron'). Clear it.
# If it was injected, we are in such a host, where the GPU child process also
# crashes (GPU process isn't usable) -> launch with GPU safety flags.
$extra = @()
if ($env:ELECTRON_RUN_AS_NODE) {
  $extra = @('--no-sandbox', '--disable-gpu', '--in-process-gpu', '--disable-gpu-sandbox')
  $env:ELECTRON_RUN_AS_NODE = $null
}

$argList = @($extra + @('.'))
Start-Process -FilePath $electron -ArgumentList $argList -WorkingDirectory $PSScriptRoot
