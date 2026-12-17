'use strict';

/**
 * Verify / prepare vendored VSCodium assets for EProject V2.0.
 * Optional: place portable VSCodium under vendor/vscodium/bin/ and code-server under vendor/ide/.
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const vendor = path.join(root, 'vendor', 'vscodium');
const buildKit = path.join(vendor, 'vscodium-master');
const productJson = path.join(vendor, 'product.json');
const ideDir = path.join(root, 'vendor', 'ide');

function ok(msg) {
  console.log(`[EProject VSCodium] ${msg}`);
}
function warn(msg) {
  console.warn(`[EProject VSCodium] ${msg}`);
}

function main() {
  if (!fs.existsSync(vendor)) {
    warn('vendor/vscodium missing — run from EProjectV2.0 root after install');
    process.exitCode = 1;
    return;
  }
  if (fs.existsSync(buildKit)) {
    ok('vscodium-master build kit present');
  } else {
    warn('vscodium-master missing (build kit optional for runtime)');
  }
  if (fs.existsSync(productJson)) {
    try {
      const p = JSON.parse(fs.readFileSync(productJson, 'utf8'));
      ok(`product: ${p.nameLong || p.nameShort} · marketplace open-vsx`);
    } catch (e) {
      warn(`product.json invalid: ${e.message}`);
      process.exitCode = 1;
    }
  } else {
    warn('product.json missing');
    process.exitCode = 1;
  }
  if (!fs.existsSync(ideDir)) {
    fs.mkdirSync(ideDir, { recursive: true });
  }
  const offlineHost = [
    path.join(ideDir, 'code-server.cmd'),
    path.join(ideDir, 'code-server.sh'),
    path.join(ideDir, 'code-server', 'out', 'node', 'entry.js'),
  ].some((p) => fs.existsSync(p));
  if (offlineHost) {
    ok('offline web host present in vendor/ide/code-server');
  } else {
    warn('offline host missing — place code-server under vendor/ide/code-server');
  }

  // Native-addon fallbacks (winregistry / sqlite3 / deviceid / cpu-features)
  const nm = path.join(ideDir, 'code-server', 'lib', 'vscode', 'node_modules');
  const checks = [
    ['@vscode/windows-registry/dist/index.js', 'GetStringRegKey', '@vscode/windows-registry/build/Release/winregistry.node'],
    ['@vscode/sqlite3/lib/sqlite3-binding.js', 'DatabaseSync', '@vscode/sqlite3/build/Release/vscode-sqlite3.node'],
    ['@vscode/deviceid/dist/storage.js', 'setDeviceId', '@vscode/deviceid/build/Release/windows.node'],
    ['cpu-features/lib/index.js', 'getCPUInfo', 'cpu-features/build/Release/cpufeatures.node'],
  ];
  for (const [rel, marker, nativeRel] of checks) {
    const p = path.join(nm, ...rel.split('/'));
    if (!fs.existsSync(p)) {
      // cpu-features is optional and absent from official release archives
      if (rel.startsWith('cpu-features/') && !fs.existsSync(path.join(nm, 'cpu-features'))) continue;
      warn(`missing ${rel}`);
      continue;
    }
    const src = fs.readFileSync(p, 'utf8');
    if (src.includes(marker) && (src.includes('EProject offline host') || src.includes('node:sqlite'))) {
      ok(`patched ${rel}`);
    } else if (nativeRel && fs.existsSync(path.join(nm, ...nativeRel.split('/')))) {
      ok(`native build present ${nativeRel}`);
    } else {
      warn(`${rel} may need offline host patch (missing native .node)`);
    }
  }

  // Language pack asset for packaged .exe (offline Chinese)
  const langExt = path.join(ideDir, 'langpack', 'zh-hans', 'extension', 'package.json');
  const langVsix = path.join(ideDir, 'langpack', 'zh-hans.vsix');
  if (fs.existsSync(langExt)) {
    ok('bundled zh-hans language pack present (vendor/ide/langpack)');
  } else if (fs.existsSync(langVsix)) {
    ok('bundled zh-hans.vsix present (will extract on first run)');
  } else {
    warn('zh-hans language pack not bundled — packaged exe will not default to Chinese offline');
  }

  const binDir = path.join(vendor, 'bin');
  if (!fs.existsSync(binDir)) fs.mkdirSync(binDir, { recursive: true });
  ok('done. Software pane = always-on embedded VSCodium (offline host preferred)');
}

main();
