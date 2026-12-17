'use strict';

const fs = require('fs');
const path = require('path');

const IGNORE = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '__pycache__',
  '.cache',
  '.vs',
  'Debug',
  'Release',
]);

const MAX_FILES = 4000;
const MAX_DEPTH = 12;

function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function languageFor(file) {
  const ext = path.extname(file).toLowerCase();
  const map = {
    '.js': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.jsx': 'javascript',
    '.json': 'json',
    '.html': 'html',
    '.htm': 'html',
    '.css': 'css',
    '.scss': 'scss',
    '.less': 'less',
    '.py': 'python',
    '.c': 'c',
    '.h': 'c',
    '.cpp': 'cpp',
    '.cc': 'cpp',
    '.cxx': 'cpp',
    '.hpp': 'cpp',
    '.hh': 'cpp',
    '.ino': 'cpp',
    '.s': 'asm',
    '.asm': 'asm',
    '.md': 'markdown',
    '.txt': 'plaintext',
    '.yml': 'yaml',
    '.yaml': 'yaml',
    '.toml': 'ini',
    '.ini': 'ini',
    '.cfg': 'ini',
    '.ld': 'plaintext',
    '.cmake': 'plaintext',
    '.mk': 'plaintext',
    '.sh': 'shell',
    '.bat': 'bat',
    '.ps1': 'shell',
    '.rs': 'rust',
    '.go': 'go',
    '.java': 'java',
    '.cs': 'csharp',
    '.xml': 'xml',
    '.svg': 'xml',
    '.kicad_sch': 'plaintext',
    '.kicad_pcb': 'plaintext',
    '.kicad_pro': 'json',
  };
  return map[ext] || 'plaintext';
}

async function listDir(dir) {
  const fsp = fs.promises;
  let st = null;
  try { st = await fsp.stat(dir); } catch { /* invalid */ }
  if (!st || !st.isDirectory()) {
    return { ok: false, message: `不是有效目录: ${dir}`, entries: [] };
  }
  let names = [];
  try {
    names = await fsp.readdir(dir);
  } catch (e) {
    return { ok: false, message: e.message, entries: [] };
  }
  const entries = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    if (IGNORE.has(name)) continue;
    const full = path.join(dir, name);
    let st2 = null;
    try { st2 = await fsp.stat(full); } catch { continue; }
    if (!st2) continue;
    entries.push({
      name,
      path: full,
      isDir: st2.isDirectory(),
      size: st2.isFile() ? st2.size : 0,
      mtime: st2.mtimeMs,
    });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  });
  return { ok: true, path: dir, entries };
}

async function readTree(rootDir, opts = {}) {
  const fsp = fs.promises;
  const result = [];
  let count = 0;
  let nodes = 0;
  const maxFiles = Math.max(1, Math.min(Number(opts.maxFiles) || MAX_FILES, 50000));
  const maxDepth = Math.max(1, Math.min(Number(opts.maxDepth) || MAX_DEPTH, 64));
  const maxNodes = Math.max(1, Math.min(Number(opts.maxNodes) || 50000, 200000));

  async function walk(dir, depth) {
    if (depth > maxDepth || count >= maxFiles || nodes >= maxNodes) return;
    let names = [];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return;
    }
    names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const name of names) {
      if (name.startsWith('.') || IGNORE.has(name)) continue;
      if (count >= maxFiles || nodes >= maxNodes) return;
      const full = path.join(dir, name);
      let st;
      try {
        st = await fsp.stat(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        result.push({ name, path: full, isDir: true, depth });
        nodes += 1;
        await walk(full, depth + 1);
      } else if (st.isFile()) {
        count += 1;
        nodes += 1;
        result.push({
          name,
          path: full,
          isDir: false,
          depth,
          size: st.size,
          lang: languageFor(full),
        });
      }
    }
  }

  await walk(rootDir, 0);
  return { ok: true, rootDir, nodes: result, truncated: count >= maxFiles || nodes >= maxNodes };
}

async function readFileHead(filePath, maxBytes = 64 * 1024) {
  const fsp = fs.promises;
  const cap = Math.max(1, Math.min(Number(maxBytes) || 64 * 1024, 8 * 1024 * 1024));
  let st;
  try {
    st = await fsp.stat(filePath);
  } catch {
    return { ok: false, message: `文件不存在: ${filePath}` };
  }
  if (!st.isFile()) return { ok: false, message: `不是文件: ${filePath}` };
  const take = Math.min(cap, st.size);
  let fh = null;
  try {
    fh = await fsp.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(take);
    let read = 0;
    if (take > 0) {
      const r = await fh.read(buf, 0, take, 0);
      read = r.bytesRead || 0;
    }
    const body = buf.subarray(0, read);
    return {
      ok: true,
      path: filePath,
      content: body.toString('utf8'),
      lang: languageFor(filePath),
      size: st.size,
      bytes: read,
      truncated: st.size > read,
      mtime: st.mtimeMs,
    };
  } catch (e) {
    return { ok: false, message: e.message };
  } finally {
    if (fh) { try { await fh.close(); } catch { /* ignore */ } }
  }
}

function readFile(filePath) {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return { ok: false, message: `文件不存在: ${filePath}` };
  if (st.size > 8 * 1024 * 1024) {
    return { ok: false, message: '文件过大（>8MB），已拒绝载入编辑器。' };
  }
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return {
      ok: true,
      path: filePath,
      content,
      lang: languageFor(filePath),
      size: st.size,
      mtime: st.mtimeMs,
    };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

function writeFile(filePath, content) {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
    const st = safeStat(filePath);
    return { ok: true, path: filePath, mtime: st ? st.mtimeMs : Date.now() };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

function statPath(p) {
  const st = safeStat(p);
  if (!st) return { ok: false, exists: false };
  return {
    ok: true,
    exists: true,
    isDir: st.isDirectory(),
    isFile: st.isFile(),
    size: st.size,
    mtime: st.mtimeMs,
  };
}

module.exports = {
  listDir,
  readTree,
  readFile,
  readFileHead,
  writeFile,
  statPath,
  languageFor,
};
