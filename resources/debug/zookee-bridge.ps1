# EProject V5.3 — Zookee 串口桥（PowerShell 5.1，.NET SerialPort）
#
# 为什么用 PowerShell：EProject 的 node_modules 里没有 serialport 原生模块（仓库零依赖），
# 而 .NET 自带 System.IO.Ports，所以主进程 spawn 这个脚本常驻，用 stdio 上的 NDJSON 收发命令。
#
# 帧格式（与 上位机/MEIL_Work/serial_comm.py 完全一致）：
#   请求 = [cmd:u8] [+ 参数]
#   响应 = 0xFF 0xFF <len:u16 LE> <payload…>
# 本脚本只做「读字节 + 拆帧 + 数值解析」，不做单位换算（mV/V 的换算在主进程 lib/debug/zookee.js，
# 便于单测；常量与 Python 版一一对应）。Decode-* 是纯函数，selftest 命令用合成帧验证它们。
#
#  stdin  : 每行一个 JSON  {id, cmd, ...}
#  stdout : 每行一个 JSON  {id, ok, ...} / 主动事件 {evt:"rx", hex:"…"}
#
#  cmd 一览：ping / ports / open / close / status / monitor / flush / selftest /
#            osc / osc_enter / osc_set / spec / spec_enter / spec_set / wave / wave_set /
#            pwm / pwm_set / power / power_set / send / read / quit

$ErrorActionPreference = 'Continue'
try { Add-Type -AssemblyName System.IO.Ports -ErrorAction Stop | Out-Null } catch { }

# stdio 一律 UTF-8：否则 PowerShell 5.1 会按 GBK 写 stdout，主进程读到的中文全是乱码
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$script:port = $null
$script:monitor = $false

function Write-Line([string]$text) {
  [Console]::Out.WriteLine($text)
  [Console]::Out.Flush()
}
function Write-Json($obj) {
  Write-Line ($obj | ConvertTo-Json -Compress -Depth 8)
}
function Reply($id, $ok, $extra) {
  $o = [ordered]@{ id = $id; ok = [bool]$ok }
  if ($extra) { foreach ($k in $extra.Keys) { $o[$k] = $extra[$k] } }
  Write-Json $o
}
function Err-Reply($id, [string]$msg) { Reply $id $false ([ordered]@{ error = $msg }) }

function Get-PortNames {
  $names = [System.IO.Ports.SerialPort]::GetPortNames()
  $list = @()
  foreach ($n in $names) {
    $desc = ''
    try {
      $mo = New-Object System.Management.ManagementObjectSearcher("SELECT * FROM Win32_PnPEntity WHERE Name LIKE '%($n)%'")
      foreach ($d in $mo.Get()) { $desc = $d.Name; break }
    } catch { }
    $list += [ordered]@{ name = $n; desc = $desc }
  }
  , $list
}

function Read-Exact([int]$count, [int]$timeoutMs) {
  if (-not $script:port -or -not $script:port.IsOpen) { return $null }
  $buf = New-Object byte[] $count
  $got = 0
  $deadline = (Get-Date).AddMilliseconds($timeoutMs)
  while ($got -lt $count -and (Get-Date) -lt $deadline) {
    $avail = $script:port.BytesToRead
    if ($avail -le 0) { Start-Sleep -Milliseconds 4; continue }
    $want = [Math]::Min($avail, $count - $got)
    try { $n = $script:port.Read($buf, $got, $want) } catch { $n = 0 }
    if ($n -gt 0) { $got += $n }
  }
  if ($got -lt $count) { return $null }
  return $buf
}

function Send-Bytes([byte[]]$bytes) {
  if (-not $script:port -or -not $script:port.IsOpen) { throw '串口未打开' }
  $script:port.Write($bytes, 0, $bytes.Length)
}
function Send-Cmd([int]$cmd) { Send-Bytes ([byte[]]@($cmd)) }
function Send-FloatCmd([int]$cmd, [single]$value) {
  $b = [BitConverter]::GetBytes($value)
  Send-Bytes ([byte[]]@($cmd) + $b)
}
function Frame-Len([byte[]]$data) {
  # 只认 0xFF 0xFF + u16 LE 的帧头；不合法返回 -1
  if (-not $data -or $data.Length -lt 4) { return -1 }
  if ($data[0] -ne 0xFF -or $data[1] -ne 0xFF) { return -1 }
  return [int][BitConverter]::ToUInt16($data, 2)
}
function Hex-Of([byte[]]$b) {
  if (-not $b) { return '' }
  return -join ($b | ForEach-Object { $_.ToString('x2') })
}

# ----------------------------------------------------------------- 纯解析（selftest 也走这些函数）
function Decode-Osc([byte[]]$head, [byte[]]$body) {
  $len = Frame-Len $head
  if ($len -ne 230) { throw "示波器帧长异常：$len（期望 230）" }
  $ch1 = New-Object 'int[]' 230
  $ch2 = New-Object 'int[]' 230
  for ($i = 0; $i -lt 230; $i++) {
    $ch1[$i] = [BitConverter]::ToInt16($body, $i * 4)
    $ch2[$i] = [BitConverter]::ToInt16($body, $i * 4 + 2)
  }
  return [ordered]@{
    freq_ch1 = [BitConverter]::ToSingle($head, 4)
    freq_ch2 = [BitConverter]::ToSingle($head, 8)
    len = $len
    ch1 = $ch1
    ch2 = $ch2
  }
}
function Decode-Spec([byte[]]$head, [byte[]]$body) {
  $len = Frame-Len $head
  if ($len -ne 128) { throw "频谱帧长异常：$len（期望 128）" }
  $c1 = New-Object 'single[]' 128
  $c2 = New-Object 'single[]' 128
  for ($i = 0; $i -lt 128; $i++) {
    $c1[$i] = [BitConverter]::ToSingle($body, $i * 8)
    $c2[$i] = [BitConverter]::ToSingle($body, $i * 8 + 4)
  }
  return [ordered]@{ len = $len; ch1 = $c1; ch2 = $c2 }
}
function Decode-Wave([byte[]]$d) {
  $len = Frame-Len $d
  if ($len -lt 0) { throw '信号发生器帧头异常' }
  return [ordered]@{
    wave_type = [BitConverter]::ToUInt16($d, 4)
    vpp       = [BitConverter]::ToSingle($d, 8)
    freq      = [BitConverter]::ToSingle($d, 12)
    offset    = [BitConverter]::ToSingle($d, 16)
    duty      = [BitConverter]::ToSingle($d, 20)
  }
}
function Decode-Pwm([byte[]]$d) {
  $len = Frame-Len $d
  if ($len -lt 0) { throw 'PWM 帧头异常' }
  return [ordered]@{ freq = [BitConverter]::ToSingle($d, 4); duty = [BitConverter]::ToSingle($d, 8) }
}
function Decode-Power([byte[]]$d) {
  $len = Frame-Len $d
  if ($len -lt 0) { throw '电压帧头异常' }
  return [ordered]@{ voltage = [BitConverter]::ToSingle($d, 4) }
}

function Hex-ToBytes([string]$hex) {
  $clean = ($hex -replace '[^0-9a-fA-F]', '')
  if ($clean.Length % 2 -ne 0) { throw 'hex 长度必须是偶数' }
  $bytes = New-Object byte[] ($clean.Length / 2)
  for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($clean.Substring($i * 2, 2), 16) }
  return $bytes
}

# ----------------------------------------------------------------- 合成帧自检（无需硬件）
function Build-OscFrame {
  $head = New-Object byte[] 12
  $head[0] = 0xFF; $head[1] = 0xFF
  $head[2] = 230; $head[3] = 0
  [Array]::Copy([BitConverter]::GetBytes([single]1234.5), 0, $head, 4, 4)
  [Array]::Copy([BitConverter]::GetBytes([single]678.25), 0, $head, 8, 4)
  $body = New-Object byte[] (230 * 4)
  for ($i = 0; $i -lt 230; $i++) {
    [Array]::Copy([BitConverter]::GetBytes([int16]($i - 115)), 0, $body, $i * 4, 2)
    [Array]::Copy([BitConverter]::GetBytes([int16](2048 - $i)), 0, $body, $i * 4 + 2, 2)
  }
  return @($head, $body)
}
function Build-SpecFrame {
  $head = New-Object byte[] 4
  $head[0] = 0xFF; $head[1] = 0xFF
  $head[2] = 128; $head[3] = 0
  $body = New-Object byte[] (128 * 8)
  for ($i = 0; $i -lt 128; $i++) {
    [Array]::Copy([BitConverter]::GetBytes([single]($i * 0.5)), 0, $body, $i * 8, 4)
    [Array]::Copy([BitConverter]::GetBytes([single](-$i * 0.25)), 0, $body, $i * 8 + 4, 4)
  }
  return @($head, $body)
}
function Build-WaveFrame {
  $d = New-Object byte[] 28
  $d[0] = 0xFF; $d[1] = 0xFF; $d[2] = 20; $d[3] = 0
  [Array]::Copy([BitConverter]::GetBytes([uint16]2), 0, $d, 4, 2)
  [Array]::Copy([BitConverter]::GetBytes([single]3.3), 0, $d, 8, 4)
  [Array]::Copy([BitConverter]::GetBytes([single]1000.0), 0, $d, 12, 4)
  [Array]::Copy([BitConverter]::GetBytes([single]1.65), 0, $d, 16, 4)
  [Array]::Copy([BitConverter]::GetBytes([single]50.0), 0, $d, 20, 4)
  return $d
}
function Build-PwmFrame {
  $d = New-Object byte[] 12
  $d[0] = 0xFF; $d[1] = 0xFF; $d[2] = 8; $d[3] = 0
  [Array]::Copy([BitConverter]::GetBytes([single]5000.0), 0, $d, 4, 4)
  [Array]::Copy([BitConverter]::GetBytes([single]25.0), 0, $d, 8, 4)
  return $d
}
function Build-PowerFrame {
  $d = New-Object byte[] 8
  $d[0] = 0xFF; $d[1] = 0xFF; $d[2] = 4; $d[3] = 0
  [Array]::Copy([BitConverter]::GetBytes([single]12.34), 0, $d, 4, 4)
  return $d
}

function Do-SelfTest {
  $oscF = Build-OscFrame
  $osc = Decode-Osc $oscF[0] $oscF[1]
  $specF = Build-SpecFrame
  $spec = Decode-Spec $specF[0] $specF[1]
  $wave = Decode-Wave (Build-WaveFrame)
  $pwm = Decode-Pwm (Build-PwmFrame)
  $power = Decode-Power (Build-PowerFrame)
  $okOsc = ($osc.ch1[0] -eq -115) -and ($osc.ch1[229] -eq 114) -and ($osc.ch2[0] -eq 2048) -and ($osc.ch2[229] -eq 1819) -and ([Math]::Abs($osc.freq_ch1 - 1234.5) -lt 0.01)
  $okSpec = ([Math]::Abs($spec.ch1[127] - 63.5) -lt 0.01) -and ([Math]::Abs($spec.ch2[127] + 31.75) -lt 0.01)
  $okWave = ($wave.wave_type -eq 2) -and ([Math]::Abs($wave.vpp - 3.3) -lt 0.001) -and ([Math]::Abs($wave.freq - 1000) -lt 0.001)
  $okPwm = ([Math]::Abs($pwm.freq - 5000) -lt 0.001) -and ([Math]::Abs($pwm.duty - 25) -lt 0.001)
  $okPower = ([Math]::Abs($power.voltage - 12.34) -lt 0.001)
  return [ordered]@{
    ok = ($okOsc -and $okSpec -and $okWave -and $okPwm -and $okPower)
    osc = [ordered]@{ ok = $okOsc; freq_ch1 = $osc.freq_ch1; freq_ch2 = $osc.freq_ch2; first = $osc.ch1[0]; last = $osc.ch1[229]; ch2_first = $osc.ch2[0]; ch2_last = $osc.ch2[229] }
    spec = [ordered]@{ ok = $okSpec; ch1_127 = $spec.ch1[127]; ch2_127 = $spec.ch2[127] }
    wave = [ordered]@{ ok = $okWave; type = $wave.wave_type; vpp = $wave.vpp; freq = $wave.freq; offset = $wave.offset; duty = $wave.duty }
    pwm = [ordered]@{ ok = $okPwm; freq = $pwm.freq; duty = $pwm.duty }
    power = [ordered]@{ ok = $okPower; voltage = $power.voltage }
  }
}

# ----------------------------------------------------------------- 主循环
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if (-not $line) { continue }

  $req = $null
  try { $req = $line | ConvertFrom-Json } catch { Write-Json @{ id = 0; ok = $false; error = 'bad json' }; continue }
  $id = $req.id
  $cmd = $req.cmd

  try {
    switch ($cmd) {
      'ping' { Reply $id $true ([ordered]@{ pong = $true; ps = $PSVersionTable.PSVersion.ToString() }) }
      'selftest' { Reply $id $true (Do-SelfTest) }
      'ports' { Reply $id $true ([ordered]@{ ports = (Get-PortNames) }) }
      'status' {
        Reply $id $true ([ordered]@{
            open    = [bool]($script:port -and $script:port.IsOpen)
            port    = if ($script:port) { $script:port.PortName } else { '' }
            baud    = if ($script:port) { $script:port.BaudRate } else { 0 }
            monitor = $script:monitor
          })
      }
      'open' {
        if ($script:port -and $script:port.IsOpen) { $script:port.Close() }
        $baud = if ($req.baud) { [int]$req.baud } else { 9600 }
        $sp = New-Object System.IO.Ports.SerialPort($req.port, $baud, 'None', 8, 'One')
        $sp.ReadTimeout = 60
        $sp.WriteTimeout = 500
        $sp.Open()
        $script:port = $sp
        Reply $id $true ([ordered]@{ port = $sp.PortName; baud = $baud })
      }
      'close' {
        if ($script:port -and $script:port.IsOpen) { $script:port.Close() }
        $script:monitor = $false
        Reply $id $true ([ordered]@{ closed = $true })
      }
      'monitor' {
        $script:monitor = [bool]$req.on
        Reply $id $true ([ordered]@{ monitor = $script:monitor })
      }
      'flush' {
        if ($script:port -and $script:port.IsOpen) { $script:port.DiscardInBuffer(); $script:port.DiscardOutBuffer() }
        Reply $id $true ([ordered]@{ flushed = $true })
      }
      'osc_enter' {
        Send-Cmd 0x10
        $d = Read-Exact 8 300
        if (-not $d) { Reply $id $true ([ordered]@{ entered = $false }) }
        else { Reply $id $true ([ordered]@{ entered = $true; len = (Frame-Len $d); value = [BitConverter]::ToUInt16($d, 4) }) }
      }
      'osc' {
        Send-Cmd 0x11
        $head = Read-Exact 12 300
        if (-not $head) { throw '读示波器头失败（12 字节超时）' }
        $len = Frame-Len $head
        if ($len -ne 230) { throw "示波器帧长异常：$len（期望 230）" }
        $body = Read-Exact (230 * 4) 500
        if (-not $body) { throw '读示波器采样失败（920 字节超时）' }
        Reply $id $true (Decode-Osc $head $body)
      }
      'osc_set' {
        $tb = if ($null -ne $req.timebase) { [int]$req.timebase } else { -1 }
        $vd = if ($null -ne $req.vdiv) { [int]$req.vdiv } else { -1 }
        if ($tb -ge 0) { Send-Bytes ([byte[]]@(0x14, $tb)) }
        if ($vd -ge 0) { Send-Bytes ([byte[]]@(0x15, $vd)) }
        Reply $id $true ([ordered]@{ timebase = $tb; vdiv = $vd })
      }
      'spec_enter' {
        Send-Cmd 0x20
        $d = Read-Exact 6 300
        if (-not $d) { Reply $id $true ([ordered]@{ entered = $false }) }
        else { Reply $id $true ([ordered]@{ entered = $true; len = (Frame-Len $d) }) }
      }
      'spec' {
        Send-Cmd 0x21
        $head = Read-Exact 4 300
        if (-not $head) { throw '读频谱头失败' }
        $len = Frame-Len $head
        if ($len -ne 128) { throw "频谱帧长异常：$len（期望 128）" }
        $body = Read-Exact (128 * 8) 600
        if (-not $body) { throw '读频谱数据失败' }
        Reply $id $true (Decode-Spec $head $body)
      }
      'spec_set' {
        $f = [int]$req.freq
        Send-Bytes ([byte[]]@(0x24, $f))
        Reply $id $true ([ordered]@{ freq = $f })
      }
      'wave' {
        Send-Cmd 0x30
        $d = Read-Exact 28 400
        if (-not $d) { throw '读信号发生器参数失败' }
        Reply $id $true (Decode-Wave $d)
      }
      'wave_set' {
        $wt = if ($null -ne $req.wave_type) { $req.wave_type } else { $req.type }
        if ($null -ne $wt) {
          $map = @{ 0 = 0x33; 1 = 0x32; 2 = 0x31 }
          $c = $map[[int]$wt]
          if ($c) { Send-Cmd $c }
        }
        if ($null -ne $req.vpp) { Send-FloatCmd 0x34 ([single]$req.vpp) }
        if ($null -ne $req.freq) { Send-FloatCmd 0x35 ([single]$req.freq) }
        if ($null -ne $req.offset) { Send-FloatCmd 0x36 ([single]$req.offset) }
        if ($null -ne $req.duty) { Send-FloatCmd 0x37 ([single]$req.duty) }
        Reply $id $true ([ordered]@{ applied = $true })
      }
      'pwm' {
        Send-Cmd 0x40
        $d = Read-Exact 12 400
        if (-not $d) { throw '读 PWM 参数失败' }
        Reply $id $true (Decode-Pwm $d)
      }
      'pwm_set' {
        if ($null -ne $req.freq) { Send-FloatCmd 0x41 ([single]$req.freq) }
        if ($null -ne $req.duty) { Send-FloatCmd 0x42 ([single]$req.duty) }
        Reply $id $true ([ordered]@{ applied = $true })
      }
      'power' {
        Send-Cmd 0x50
        $d = Read-Exact 8 400
        if (-not $d) { throw '读电压失败' }
        Reply $id $true (Decode-Power $d)
      }
      'power_set' {
        Send-FloatCmd 0x51 ([single]$req.value)
        Reply $id $true ([ordered]@{ applied = $true })
      }
      'send' {
        $bytes = Hex-ToBytes ([string]$req.hex)
        Send-Bytes $bytes
        Reply $id $true ([ordered]@{ sent = $bytes.Length; hex = (Hex-Of $bytes) })
      }
      'read' {
        $count = if ($req.count) { [int]$req.count } else { 64 }
        $tmo = if ($req.timeoutMs) { [int]$req.timeoutMs } else { 300 }
        if (-not $script:port -or -not $script:port.IsOpen) { throw '串口未打开' }
        $deadline = (Get-Date).AddMilliseconds($tmo)
        while ($script:port.BytesToRead -le 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 5 }
        $avail = $script:port.BytesToRead
        if ($avail -gt 0) {
          $n = [Math]::Min($avail, $count)
          $buf = New-Object byte[] $n
          $n = $script:port.Read($buf, 0, $n)
          if ($n -gt 0) { $buf = $buf[0..($n - 1)] } else { $buf = @() }
          Reply $id $true ([ordered]@{ bytes = $n; hex = (Hex-Of ([byte[]]$buf)) })
        }
        else { Reply $id $true ([ordered]@{ bytes = 0; hex = '' }) }
      }
      'quit' { Reply $id $true ([ordered]@{ bye = $true }); break }
      default { Err-Reply $id "unknown cmd: $cmd" }
    }
  }
  catch {
    Err-Reply $id $_.Exception.Message
  }

  # 监视模式：把串口里随时到达的字节当事件推出去（通讯信息采集用）
  if ($script:monitor -and $script:port -and $script:port.IsOpen) {
    try {
      $avail = $script:port.BytesToRead
      if ($avail -gt 0) {
        $n = [Math]::Min($avail, 4096)
        $buf = New-Object byte[] $n
        $n = $script:port.Read($buf, 0, $n)
        if ($n -gt 0) { $buf = $buf[0..($n - 1)] } else { $buf = @() }
        Write-Json ([ordered]@{ evt = 'rx'; bytes = $n; hex = (Hex-Of ([byte[]]$buf)); t = (Get-Date).ToString('HH:mm:ss.fff') })
      }
    } catch { }
  }
}

if ($script:port -and $script:port.IsOpen) { $script:port.Close() }
