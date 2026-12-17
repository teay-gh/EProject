/* 独立窗口的系统圆角（用户 2026-10-26：「将某个工作区发送到第二屏幕后，由于屏幕分辨率不一致，
 * 圆角会很大」）。
 *
 * 背景：Windows 11 的 DWM 会给无边框窗口自动加外轮廓圆角，半径按 DPI 算；窗口送到另一块
 * 缩放不同的屏幕上时（实测：主屏 200% / 第二屏 100%），这个半径被按错的倍率算大（约 2 倍）。
 * DWMWA_WINDOW_CORNER_PREFERENCE 只有 3 档（默认/不圆/小圆），给不出「按目标屏倍率」的
 * 精确半径 —— 所以做法是：**DWM 圆角整个关掉（1=DONOTROUND），可见圆角由页面自己画**
 * （detached.html 的 #dp-shell border-radius:8px；CSS px = DIP，自带分辨率倍率换算，
 * 任何屏上都是主屏那道标准曲率，这就是用户说的「可以计算分辨率倍率」）。
 *
 * 不引原生模块：拿 BrowserWindow 的 HWND 后，用一次性隐藏 powershell 调 dwmapi.dll
 * （Add-Type + DllImport）。Win10 没有这个属性，调用失败静默忽略（Win10 本来也不圆角）。 */
const { execFile } = require('child_process');

const DWMWA_WINDOW_CORNER_PREFERENCE = 33;

/**
 * 关掉某个窗口的系统圆角（直角）。fire-and-forget，不阻塞窗口创建。
 * @param {import('electron').BrowserWindow} win
 * @param {number} preference 1=不圆角 3=小圆角（默认 1）
 */
function setWindowCorners(win, preference = 1) {
  try {
    if (!win || win.isDestroyed()) return false;
    const buf = win.getNativeWindowHandle();
    // 64 位下 HWND 是 8 字节小端；32 位兜底 4 字节
    const hwnd = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
    const ps = [
      'Add-Type -Namespace EProj -Name Dwm -MemberDefinition \'[DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);\'',
      `$v = ${Number(preference) || 1}`,
      `[EProj.Dwm]::DwmSetWindowAttribute([IntPtr]0x${hwnd.toString(16)}, ${DWMWA_WINDOW_CORNER_PREFERENCE}, [ref]$v, 4) | Out-Null`,
    ].join('\n');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
      { windowsHide: true },
      () => {} // 老系统/被策略拦都静默：保持系统默认圆角即可
    );
    return true;
  } catch {
    return false;
  }
}

/** 独立窗口的标准处理：不要系统圆角（跨屏半径不一致的问题就此消失）。 */
function disableWindowRounding(win) {
  return setWindowCorners(win, 1);
}

module.exports = { setWindowCorners, disableWindowRounding };
