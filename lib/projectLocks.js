'use strict';

/**
 * 跨窗口 / 跨进程的项目独占锁。
 *
 * 一个 EProject 进程可以开多个窗口（第二次点 start.bat 时由 second-instance
 * 直接建新窗口，共享主进程里的 code-server / AI 引擎 / 工作台桥）；但同一个
 * 项目只能被一个窗口打开。锁文件放在 userData/project-locks/，所以即使
 * EPROJECT_ALLOW_MULTI=1 的验证实例真的是另一个进程，也能看到同一份锁。
 *
 * 记录里带 pid + instanceId + ownerId：
 *   - ownerId 是「本进程实例 + webContents.id」，同一进程的两个窗口互斥；
 *   - pid 已不存在 → 视为崩溃残留，下一次 acquire/list 自动清掉。
 * 这不是安全沙箱，只防误开同一项目。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');

const INSTANCE_ID = `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
let lockDir = null;

function ensureDir() {
  if (!lockDir) {
    const base = app.getPath('userData');
    lockDir = path.join(base, 'project-locks');
  }
  fs.mkdirSync(lockDir, { recursive: true });
  return lockDir;
}

/** 项目 id 允许任意字符；文件名用 hash，避免路径注入。 */
function fileFor(projectId) {
  const key = crypto.createHash('sha1').update(String(projectId)).digest('hex');
  return path.join(ensureDir(), `${key}.json`);
}

function readRecord(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const rec = JSON.parse(raw);
    return rec && typeof rec === 'object' ? rec : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    // Windows 上对同用户但受保护进程可能返回 EPERM；仍是在运行的进程。
    return Boolean(err && err.code === 'EPERM');
  }
}

function isStale(rec) {
  return !rec || !pidAlive(rec.pid);
}

function ownerFor(webContents) {
  return `${INSTANCE_ID}:${webContents && webContents.id ? webContents.id : 'main'}`;
}

/**
 * 尝试占用项目。返回 { ok, owner? }；已由别的活窗口/进程持有时 ok:false。
 * 对同一个 owner 是幂等的，重复调用不会报错。
 */
function acquire(projectId, ownerId) {
  const id = String(projectId || '').trim();
  if (!id) return { ok: false, reason: 'empty-project' };
  const owner = String(ownerId || 'unknown');
  const file = fileFor(id);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      const rec = {
        projectId: id,
        ownerId: owner,
        instanceId: INSTANCE_ID,
        pid: process.pid,
        since: new Date().toISOString(),
      };
      try {
        fs.writeSync(fd, JSON.stringify(rec, null, 2), null, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, owner: owner };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        return { ok: false, reason: String((err && err.message) || err) };
      }
      const cur = readRecord(file);
      if (cur && cur.ownerId === owner) return { ok: true, owner: owner, already: true };
      if (cur && !isStale(cur)) {
        return { ok: false, reason: 'locked', owner: cur.ownerId, pid: cur.pid };
      }
      // 崩溃/强杀留下的锁：删掉后重试。
      try { fs.unlinkSync(file); } catch { /* 另一个进程可能刚抢先清理 */ }
    }
  }
  return { ok: false, reason: 'lock-race' };
}

function release(projectId, ownerId) {
  const id = String(projectId || '').trim();
  if (!id) return false;
  const file = fileFor(id);
  const cur = readRecord(file);
  if (!cur) return false;
  if (String(cur.ownerId) !== String(ownerId)) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** 删除项目时清掉锁；项目已经不存在，不需要关心 owner。 */
function drop(projectId) {
  const id = String(projectId || '').trim();
  if (!id) return false;
  try {
    fs.unlinkSync(fileFor(id));
    return true;
  } catch {
    return false;
  }
}

/** 当前窗口/进程的锁列表；只返回项目 id 和是否本窗口持有。 */
function list(ownerId) {
  const dir = ensureDir();
  const out = {};
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const rec = readRecord(file);
    if (!rec || isStale(rec)) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      continue;
    }
    if (rec.projectId) {
      out[String(rec.projectId)] = {
        ownerId: rec.ownerId,
        mine: String(rec.ownerId) === String(ownerId),
        pid: rec.pid,
        since: rec.since || '',
      };
    }
  }
  return out;
}

/** 窗口关闭时释放它持有的全部项目。 */
function releaseOwner(ownerId) {
  const dir = ensureDir();
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const rec = readRecord(file);
    if (rec && String(rec.ownerId) === String(ownerId)) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  }
}

/** 进程退出兜底：只删本实例留下的锁，不碰其它实例。 */
function releaseInstance() {
  const dir = ensureDir();
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const rec = readRecord(file);
    if (rec && String(rec.instanceId) === INSTANCE_ID) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  }
}

module.exports = {
  INSTANCE_ID,
  ownerFor,
  acquire,
  release,
  drop,
  list,
  releaseOwner,
  releaseInstance,
};
