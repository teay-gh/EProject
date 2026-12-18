'use strict';

/**
 * Renderer file-access policy.
 *
 * The embedded workbench / AI attachment UI only needs to touch files that belong
 * to a project the user registered in EProject.  Exposing a generic fs IPC to the
 * renderer made an accidental HTML injection much more useful to an attacker, so
 * keep read/list/stat/data-url operations inside those roots.  Writes are only
 * exposed through purpose-built IPC handlers (never a generic writeFile).
 *
 * This is deliberately a path-prefix check (not a security sandbox): it stops
 * accidental/remote absolute paths, but a symlink inside a project root still
 * follows the link on disk.  Real isolation would need realpath + OS-level ACLs.
 */

const path = require('path');

function norm(p) {
  try {
    return path.resolve(String(p || '')).replace(/[\\/]+$/, '');
  } catch {
    return '';
  }
}

function roots() {
  const out = new Set();
  try {
    const db = require('./store').getAll();
    for (const p of (db && db.projects) || []) {
      for (const hw of (p && p.hardware) || []) {
        if (hw && hw.rootDir) out.add(norm(hw.rootDir));
        if (hw && hw.projectFile) out.add(norm(path.dirname(hw.projectFile)));
        for (const sh of (hw && hw.sheets) || []) {
          const f = typeof sh === 'string' ? sh : sh && sh.file;
          if (f) out.add(norm(path.dirname(f)));
        }
        for (const pc of (hw && hw.pcbs) || []) {
          const f = typeof pc === 'string' ? pc : pc && pc.file;
          if (f) out.add(norm(path.dirname(f)));
        }
      }
      for (const sw of (p && p.software) || []) {
        if (sw && sw.rootDir) out.add(norm(sw.rootDir));
      }
    }
  } catch {
    /* store not ready: deny by returning no roots */
  }
  return [...out].filter(Boolean);
}

function inside(child, root) {
  const c = norm(child);
  const r = norm(root);
  if (!c || !r) return false;
  if (process.platform === 'win32') {
    const cl = c.toLowerCase();
    const rl = r.toLowerCase();
    return cl === rl || cl.startsWith(rl + '\\');
  }
  return c === r || c.startsWith(r + '/');
}

function isAllowed(p) {
  const rs = roots();
  if (!rs.length) return false;
  return rs.some((r) => inside(p, r));
}

function deny(p) {
  return { ok: false, code: 'PATH_NOT_ALLOWED', message: `路径不在当前项目内: ${p}` };
}

module.exports = { roots, isAllowed, deny, inside };
