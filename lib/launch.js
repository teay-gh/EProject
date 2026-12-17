'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync, execFile } = require('child_process');
const { promisify } = require('util');

const store = require('./store');
const execFileAsync = promisify(execFile);

function fileExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function dirExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function commonKicadBins() {
  // 实际生效的 bin（用户选了本地 KiCad 就是它的 bin）
  return [require('./kicadBundled').kicadBinDir()];
}

function detectTools() {
  const settings = store.getSettings();
  const bundled = require('./kicadBundled').detect();
  // 旧逻辑只认「settings.kicadCliPath 指向内置位置」才用它；现在路径由 kicadBundled 统一决定（本机安装），
  // 这里只需要尊重一个「显式且真实存在」的 CLI 路径（兼容老配置）。
  const explicit = settings.kicadCliPath && fileExists(settings.kicadCliPath) ? settings.kicadCliPath : '';
  const inShared = Boolean(explicit);
  const kicadCli = inShared ? explicit : bundled.kicadCliPath;

  return {
    kicadPath: bundled.kicadPath,
    kicadOk: Boolean(bundled.kicadPath),
    kicadEeschemaPath: bundled.kicadEeschemaPath,
    kicadPcbnewPath: bundled.kicadPcbnewPath,
    kicadCliPath: kicadCli,
    kicadDir: bundled.kicadDir,
    kicadRoot: bundled.root,
    kicadBundledRoot: bundled.bundledRoot,
    kicadCustom: Boolean(bundled.custom),   // true = 用的是用户在设置里选的本地 KiCad
    kicadBundled: !bundled.custom,
  };
}

function isShellExe(exe) {
  return /\.(cmd|bat|ps1)$/i.test(exe || '');
}

module.exports = {
  detectTools,
  fileExists,
  dirExists,
  kicadBundled: require('./kicadBundled'),
};
