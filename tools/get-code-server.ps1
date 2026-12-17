# EProject - fetch the embedded code-server 4.138.0 host (Windows x64)
#
# Why this script exists: git does not carry vendor/ide/code-server (about 1 GB
# unpacked, including a 140 MB copilot.exe over GitHub's 100 MB file limit).
# start.bat / start.ps1 call this script when vendor/ide/code-server/out/node/entry.js
# is missing, so a fresh clone can run after one click (network needed once).
#
# Sources, in order:
#   1. -Archive <path> / EPROJECT_CODE_SERVER_ARCHIVE
#   2. code-server-4.138.0-windows-amd64.tar.gz placed next to start.bat or in vendor\ide
#   3. -Url <url> / EPROJECT_CODE_SERVER_URL (e.g. EProject Release attachment / mirror)
#   4. Official GitHub Release v4.138.0 (code-server-4.138.0-windows-amd64.tar.gz, ~217 MB)
#
# The official archive contains bin\, lib\node.exe, out\, lib\vscode + node_modules.
# We keep the extracted code-server-4.138.0-windows-amd64 folder as vendor\ide\code-server
# so that vendor\ide\code-server\out\node\entry.js exists. The archive is deleted from
# _install_cache after success; a manually supplied archive file is left untouched.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File tools\get-code-server.ps1 -AppDir "D:\...\EProject"

param(
  [Parameter(Mandatory = $true)][string]$AppDir,
  [string]$Version = "4.138.0",
  [string]$Archive = "",
  [string]$Url = ""
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$AppDir = (Resolve-Path -LiteralPath $AppDir).Path
$ideDir = Join-Path $AppDir "vendor\ide"
$dest = Join-Path $ideDir "code-server"
$entry = Join-Path $dest "out\node\entry.js"

if (Test-Path -LiteralPath $entry) {
  Write-Host "  [code-server] already present, nothing to do"
  exit 0
}
if (-not [Environment]::Is64BitOperatingSystem) {
  Write-Host "  [code-server] only the Windows x64 build is available" -ForegroundColor Red
  exit 2
}

$asset = "code-server-$Version-windows-amd64.tar.gz"
$official = "https://github.com/coder/code-server/releases/download/v$Version/$asset"
$cacheDir = Join-Path $AppDir "_install_cache"
if (-not (Test-Path -LiteralPath $cacheDir)) { New-Item -ItemType Directory -Path $cacheDir -Force | Out-Null }
$cacheArchive = Join-Path $cacheDir $asset

function Find-LocalArchive {
  $candidates = @()
  if ($Archive) { $candidates += $Archive }
  if ($env:EPROJECT_CODE_SERVER_ARCHIVE) { $candidates += $env:EPROJECT_CODE_SERVER_ARCHIVE }
  $candidates += (Join-Path $AppDir $asset)
  $candidates += (Join-Path $ideDir $asset)
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c)) {
      $f = Get-Item -LiteralPath $c
      if (-not $f.PSIsContainer -and $f.Length -gt 50MB) { return $f.FullName }
    }
  }
  return ""
}

$archivePath = Find-LocalArchive
$downloaded = $false

if (-not $archivePath) {
  $sources = @()
  if ($Url) { $sources += @{ name = "custom"; url = $Url; max = 1800 } }
  if ($env:EPROJECT_CODE_SERVER_URL) { $sources += @{ name = "env"; url = $env:EPROJECT_CODE_SERVER_URL; max = 1800 } }
  if (-not ($sources | Where-Object { $_.url -eq $official })) {
    $sources += @{ name = "official"; url = $official; max = 1800 }
  }

  $curl = Join-Path $env:SystemRoot "System32\curl.exe"
  $errLog = Join-Path $cacheDir "curl.log"

  function Save-Archive([string]$u, [string]$out, [int]$maxSec) {
    if (Test-Path -LiteralPath $out) { Remove-Item -LiteralPath $out -Force }
    if (Test-Path -LiteralPath $curl) {
      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = $curl
      $psi.Arguments = "-L --fail --silent --show-error --max-time $maxSec --speed-limit 50000 --speed-time 20 -o `"$out`" `"$u`""
      $psi.UseShellExecute = $false
      $psi.RedirectStandardError = $true
      $psi.RedirectStandardOutput = $true
      $psi.CreateNoWindow = $true
      $proc = New-Object System.Diagnostics.Process
      $proc.StartInfo = $psi
      if (-not $proc.Start()) { throw "failed to start curl" }
      $lastPrint = -1
      while (-not $proc.HasExited) {
        Start-Sleep -Milliseconds 500
        if (Test-Path -LiteralPath $out) {
          $mb = (Get-Item -LiteralPath $out).Length / 1MB
          if ($lastPrint -lt 0 -or [math]::Abs($mb - $lastPrint) -ge 2) {
            Write-Host -NoNewline ("`r  [code-server] downloading {0:N1} MB ..." -f $mb)
            $lastPrint = $mb
          }
        }
      }
      $proc.WaitForExit()
      $code = $proc.ExitCode
      $errText = $proc.StandardError.ReadToEnd()
      $null = $proc.StandardOutput.ReadToEnd()
      $proc.Dispose()
      Write-Host ""
      if ($code -ne 0) {
        $msg = if ($errText) { $errText.Trim() } else { "" }
        throw "curl exit $code. $msg"
      }
    } else {
      Write-Host "  [code-server] downloading with Invoke-WebRequest (curl.exe not found)..."
      Invoke-WebRequest -Uri $u -OutFile $out -UseBasicParsing -TimeoutSec $maxSec
    }
    if (-not (Test-Path -LiteralPath $out)) { throw "no file written" }
    $len = (Get-Item -LiteralPath $out).Length
    if ($len -lt 50MB) { throw "file too small ($len bytes)" }
  }

  $got = $false
  foreach ($s in $sources) {
    try {
      Write-Host "  [code-server] downloading $asset (~217 MB) from $($s.name)"
      Write-Host "                $($s.url)"
      Save-Archive -u $s.url -out $cacheArchive -maxSec $s.max
      $got = $true
      break
    } catch {
      Write-Host ""
      Write-Host "  [code-server] $($s.name) failed: $($_.Exception.Message)" -ForegroundColor Yellow
    }
  }
  if (-not $got) {
    Remove-Item -LiteralPath $cacheDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "  [code-server] every source failed - check network/proxy and retry" -ForegroundColor Red
    Write-Host "  [code-server] offline option: put $asset next to start.bat" -ForegroundColor Yellow
    exit 3
  }
  $archivePath = $cacheArchive
  $downloaded = $true
}

$tar = Join-Path $env:SystemRoot "System32\tar.exe"
if (-not (Test-Path -LiteralPath $tar)) {
  $cmd = Get-Command tar.exe -ErrorAction SilentlyContinue
  if ($cmd) { $tar = $cmd.Source }
}
if (-not (Test-Path -LiteralPath $tar)) {
  Write-Host "  [code-server] Windows tar.exe not found - cannot extract archive" -ForegroundColor Red
  exit 4
}

$extractDir = Join-Path $cacheDir "extract"
if (Test-Path -LiteralPath $extractDir) { Remove-Item -LiteralPath $extractDir -Recurse -Force }
New-Item -ItemType Directory -Path $extractDir -Force | Out-Null

Write-Host "  [code-server] extracting (about 690 MB, please wait)..."
$tarArgs = @("-xzf", "`"$archivePath`"", "-C", "`"$extractDir`"")
$tp = Start-Process -FilePath $tar -ArgumentList $tarArgs -NoNewWindow -Wait -PassThru
if ($tp.ExitCode -ne 0) {
  Remove-Item -LiteralPath $cacheDir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "  [code-server] tar extraction failed (exit $($tp.ExitCode)) - archive may be corrupt" -ForegroundColor Red
  exit 5
}

$inner = ""
$cand = Join-Path $extractDir "code-server-$Version-windows-amd64"
if (Test-Path -LiteralPath (Join-Path $cand "out\node\entry.js")) {
  $inner = $cand
} else {
  $dirs = @(Get-ChildItem -LiteralPath $extractDir -Directory | Where-Object {
    Test-Path -LiteralPath (Join-Path $_.FullName "out\node\entry.js")
  })
  if ($dirs.Count -gt 0) { $inner = $dirs[0].FullName }
  elseif (Test-Path -LiteralPath (Join-Path $extractDir "out\node\entry.js")) { $inner = $extractDir }
}
if (-not $inner) {
  Remove-Item -LiteralPath $cacheDir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "  [code-server] archive does not contain out\node\entry.js" -ForegroundColor Red
  exit 6
}

if (-not (Test-Path -LiteralPath $ideDir)) { New-Item -ItemType Directory -Path $ideDir -Force | Out-Null }
if (Test-Path -LiteralPath $dest) {
  Write-Host "  [code-server] replacing incomplete vendor\ide\code-server ..."
  Remove-Item -LiteralPath $dest -Recurse -Force
}
Move-Item -LiteralPath $inner -Destination $dest

if (-not (Test-Path -LiteralPath $entry)) {
  Remove-Item -LiteralPath $cacheDir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "  [code-server] extracted host is missing out\node\entry.js" -ForegroundColor Red
  exit 7
}

# Clean up the download cache; a user-supplied archive outside _install_cache stays.
Remove-Item -LiteralPath $cacheDir -Recurse -Force -ErrorAction SilentlyContinue

$firstSize = [math]::Round((Get-ChildItem -LiteralPath $dest -Recurse -File | Measure-Object Length -Sum).Sum / 1MB, 0)
Write-Host "  [code-server] done: vendor\ide\code-server ready (~$firstSize MB)"
exit 0
