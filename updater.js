'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const REQUIRED = ['server.js', 'server.jsc', 'core.node', 'panel.html', 'updater.js', 'VERSION'];
const OPTIONAL = ['install.sh', 'README.md', 'demo/1.jpg', 'demo/2.mp4'];
// server.jsc / core.node 绑定这个精确版本；它同时自带 node:sqlite（>=22.5）。
const NODE_RUNTIME_VERSION = '22.23.2';
const NODE_RUNTIME_TAG = 'v' + NODE_RUNTIME_VERSION;

function nodeRuntimeUrl(version = NODE_RUNTIME_VERSION) {
  const arch = process.arch === 'x64' ? 'linux-x64' : (process.arch === 'arm64' ? 'linux-arm64' : '');
  if (!arch) throw Error('当前架构不支持自动更新 Node：' + process.arch);
  return `https://nodejs.org/dist/v${version}/node-v${version}-${arch}.tar.xz`;
}
function nodeRuntimeWorks(bin, spawnSyncFn = spawnSync) {
  if (!bin) return false;
  try {
    const v = spawnSyncFn(bin, ['-e', 'process.stdout.write(process.versions.node)'], { encoding: 'utf8', timeout: 8000 });
    if (!v || v.status !== 0 || !v.stdout) return false;
    const major = Number(String(v.stdout).split('.')[0]);
    const minor = Number(String(v.stdout).split('.')[1]);
    if (major < 22 || (major === 22 && minor < 5)) return false;
    const q = spawnSyncFn(bin, ['-e', 'require("node:sqlite")'], { encoding: 'utf8', timeout: 8000 });
    return !!q && q.status === 0;
  } catch (_) { return false; }
}

function bad(name) {
  const n = String(name || '').replace(/\\/g, '/');
  return !n || n.startsWith('/') || n.split('/').includes('..') || n.includes('\0');
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function validateProArchive(archive, expectedVersion) {
  const ls = spawnSync('tar', ['-tzf', archive], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (ls.status !== 0) throw Error('压缩包校验失败');
  const names = ls.stdout.trim().split('\n').filter(Boolean);
  for (const n of names) if (bad(n)) throw Error('压缩包路径不安全');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pro-release-check-'));
  try {
    const x = spawnSync('tar', ['-xzf', archive, '-C', dir, '--no-same-owner', '--no-same-permissions'], { encoding: 'utf8' });
    if (x.status !== 0) throw Error('解压失败');
    const roots = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory());
    if (roots.length !== 1) throw Error('压缩包根目录异常');
    const root = path.join(dir, roots[0].name);
    for (const n of REQUIRED) {
      const p = path.join(root, n);
      const s = fs.lstatSync(p);
      if (!s.isFile() || s.isSymbolicLink()) throw Error('缺少安全发布文件 ' + n);
    }
    const v = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
    if (v !== expectedVersion) throw Error('VERSION 不一致');
    const entry = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
    if (!entry.includes("require('bytenode')") || !entry.includes("require('./server.jsc')")) throw Error('server.js 不是字节码入口');
    const elf = fs.readFileSync(path.join(root, 'core.node')).subarray(0, 4);
    if (!elf.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) throw Error('core.node 不是 ELF');
    if (fs.statSync(path.join(root, 'server.jsc')).size < 1024) throw Error('server.jsc 无效');
    return true;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 更新完成后安排一次脱离当前服务 cgroup 的重启。
 * 优先 systemd-run：重启命令不会随旧进程一起被杀。
 * 其次 systemd 托管进程直接退出，由 Restart=always 拉起。
 * 最后兼容手动 node server.js 启动：后台重新 exec 自己。
 */
function scheduleAutoRestart(options = {}) {
  const service = String(options.service || 'emby-proxy');
  const baseDir = path.resolve(options.baseDir || __dirname);
  const dataDir = path.resolve(options.dataDir || path.join(baseDir, 'data'));
  const delayMs = Math.max(300, Number(options.delayMs) || 1200);
  const sleepSec = Math.max(1, Math.ceil(delayMs / 1000));
  const env = options.env || process.env;
  const processObj = options.processObj || process;
  const nodeBin = String(options.nodeBin || processObj.execPath || 'node');
  const fsObj = options.fsObj || fs;
  const spawnFn = options.spawnFn || spawn;
  const spawnSyncFn = options.spawnSyncFn || spawnSync;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;

  let active = false;
  try {
    const status = spawnSyncFn('systemctl', ['is-active', '--quiet', service], { stdio: 'ignore', timeout: 3000 });
    active = !!status && status.status === 0 && !status.error;
  } catch (_) { /* systemd 不在或不可用时走其它路径 */ }

  if (active) {
    try {
      const unit = 'emby-proxy-update-' + Date.now();
      const cmd = `sleep ${sleepSec}; systemctl restart ${shellQuote(service)}`;
      const result = spawnSyncFn('systemd-run', ['--unit=' + unit, '--collect', '--quiet', '/bin/sh', '-c', cmd], { stdio: 'ignore', timeout: 5000 });
      if (result && result.status === 0 && !result.error) return true;
    } catch (_) { /* 回退到退出/自重启 */ }
  }

  // systemd 服务：直接退出，由安装脚本里的 Restart=always 自动拉起。
  if (env.INVOCATION_ID) {
    setTimeoutFn(() => { try { processObj.exit(0); } catch (_) {} }, delayMs);
    return true;
  }

  // 手动 node server.js：脱离当前进程组，延迟 exec 自己。
  try {
    const entry = path.join(baseDir, 'server.js');
    if (!fsObj.existsSync(entry)) return false;
    fsObj.mkdirSync(dataDir, { recursive: true });
    const logFd = fsObj.openSync(path.join(dataDir, 'restart.log'), 'a');
    const child = spawnFn('/bin/sh', ['-c', `sleep ${sleepSec}; exec "$0" "$1"`, nodeBin, entry], {
      cwd: baseDir,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env
    });
    child.unref();
    fsObj.closeSync(logFd);
    setTimeoutFn(() => { try { processObj.exit(0); } catch (_) {} }, 300);
    return true;
  } catch (_) {
    return false;
  }
}

function copyInto(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function createProUpdater(options = {}) {
  const baseDir = path.resolve(options.baseDir || __dirname);
  const dataDir = path.resolve(options.dataDir || path.join(baseDir, 'data'));
  const repo = options.repo || 'MakkaPakka518/EmbyProxyVps-Pro';
  const branch = options.branch || 'main';
  const fetchFn = options.fetchFn || global.fetch;
  const stateFile = path.join(dataDir, 'update-state.json');
  const lockFile = path.join(dataDir, 'update.lock');
  const max = 64 * 1024 * 1024;

  let state = {
    running: false, ok: null, current: readVersion(), latest: null, latestCommit: null,
    available: false, phase: '', log: [], restartNeeded: false, restartIssued: false, nodeBin: null
  };
  try {
    state = Object.assign(state, JSON.parse(fs.readFileSync(stateFile, 'utf8')), {
      running: false,
      current: readVersion()
    });
  } catch (_) { /* 无历史状态 */ }

  function readVersion() {
    try { return fs.readFileSync(path.join(baseDir, 'VERSION'), 'utf8').trim(); }
    catch (_) { return options.currentVersion || '0.0.0'; }
  }

  function tuple(v) { return String(v).split(/[-+]/)[0].split('.').map(Number); }
  function newer(a, b) {
    const x = tuple(a), y = tuple(b);
    for (let i = 0; i < 3; i++) {
      if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
    }
    return false;
  }

  function save(v = {}) {
    state = Object.assign(state, v, { current: readVersion() });
    fs.mkdirSync(dataDir, { recursive: true });
    const t = stateFile + '.tmp';
    fs.writeFileSync(t, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(t, stateFile);
  }

  function log(s) {
    state.log = (state.log || []).concat(new Date().toISOString().slice(11, 19) + '  ' + s).slice(-120);
    save();
  }

  function snapshot() {
    return JSON.parse(JSON.stringify(Object.assign({}, state, { current: readVersion() })));
  }

  // 上次更新进程被系统重启或强杀时，锁文件会残留。这里按 PID 判断：
  // 进程已不在就清掉旧锁，避免用户下一次点更新直接 EEXIST。
  function acquireLock() {
    fs.mkdirSync(dataDir, { recursive: true });
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, String(process.pid));
      return fd;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = true;
      try {
        const pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
        if (pid > 1) {
          try { process.kill(pid, 0); stale = false; }
          catch (e) { if (e.code === 'EPERM') stale = false; }
        }
      } catch (_) { /* 锁内容损坏，按残留处理 */ }
      if (!stale) throw new Error('更新正在运行');
      try { fs.unlinkSync(lockFile); } catch (_) {}
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, String(process.pid));
      return fd;
    }
  }

  async function buf(url, limit = max) {
    const headers = { 'User-Agent': 'emby-pro-updater' };
    if (process.env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
    const r = await fetchFn(url, { headers, cache: 'no-store' });
    if (!r.ok) throw Error('下载失败 HTTP ' + r.status);
    const b = Buffer.from(await r.arrayBuffer());
    if (b.length > limit) throw Error('下载内容过大');
    return b;
  }

  async function resolve() {
    try {
      const j = JSON.parse((await buf(`https://api.github.com/repos/${repo}/commits/${branch}`, 1024 * 1024)).toString());
      if (/^[0-9a-f]{40}$/.test(j.sha)) return j.sha;
    } catch (_) { /* 私库/限流时走 atom */ }
    const a = (await buf(`https://github.com/${repo}/commits/${branch}.atom`, 2 * 1024 * 1024)).toString();
    const m = a.match(/Grit::Commit\/([0-9a-f]{40})/i);
    if (!m) throw Error('无法确定最新提交');
    return m[1];
  }

  function pointServiceToBundledNode(bin) {
    const unit = `/etc/systemd/system/${options.service || 'emby-proxy'}.service`;
    if (!fs.existsSync(unit)) return false;
    let text = '';
    try { text = fs.readFileSync(unit, 'utf8'); } catch (e) { throw Error('无法读取 systemd 服务：' + e.message); }
    const line = 'ExecStart=' + bin + ' server.js';
    if (text.split(/\r?\n/).some(x => x.trim() === line)) return true;
    if (!/^ExecStart=/m.test(text)) return false;
    const next = text.replace(/^ExecStart=.*$/m, line);
    const tmp = unit + '.tmp-' + Date.now();
    try {
      fs.writeFileSync(tmp, next, { mode: 0o644 });
      fs.renameSync(tmp, unit);
      spawnSync('systemctl', ['daemon-reload'], { stdio: 'ignore', timeout: 10000 });
      return true;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      throw Error('无法把 systemd 切到新 Node：' + e.message);
    }
  }

  async function ensureNodeRuntime() {
    // 当前进程本身可用就不下载；否则优先用安装目录里已经下载好的运行时。
    if (nodeRuntimeWorks(process.execPath, spawnSync)) {
      save({ nodeBin: process.execPath });
      return process.execPath;
    }
    const bundled = path.join(baseDir, 'node', 'bin', 'node');
    if (nodeRuntimeWorks(bundled, spawnSync)) {
      pointServiceToBundledNode(bundled);
      save({ nodeBin: bundled });
      log('使用已有 Node ' + NODE_RUNTIME_TAG + '：' + bundled);
      return bundled;
    }

    const arch = process.arch === 'x64' ? 'linux-x64' : (process.arch === 'arm64' ? 'linux-arm64' : '');
    if (!arch) throw Error('当前架构不支持自动安装 Node：' + process.arch);
    const url = nodeRuntimeUrl(NODE_RUNTIME_VERSION);
    log('当前 Node ' + process.version + ' 不支持 node:sqlite，正在下载 ' + NODE_RUNTIME_TAG + '...');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pro-node-'));
    try {
      const tar = path.join(tmp, 'node.tar.xz');
      fs.writeFileSync(tar, await buf(url, 80 * 1024 * 1024));
      const stage = path.join(baseDir, '.node-new-' + Date.now());
      fs.mkdirSync(stage, { recursive: true });
      const x = spawnSync('tar', ['-xJf', tar, '-C', stage, '--strip-components=1'], { encoding: 'utf8', timeout: 120000 });
      if (x.status !== 0) throw Error('Node 解压失败');
      const newBin = path.join(stage, 'bin', 'node');
      if (!nodeRuntimeWorks(newBin, spawnSync)) throw Error('下载的 Node 不支持 node:sqlite');
      const old = path.join(baseDir, 'node.old-' + Date.now());
      const target = path.join(baseDir, 'node');
      let movedOld = false;
      if (fs.existsSync(target)) { fs.renameSync(target, old); movedOld = true; }
      try {
        fs.renameSync(stage, target);
        try { fs.chmodSync(path.join(target, 'bin', 'node'), 0o755); } catch (_) {}
        pointServiceToBundledNode(path.join(target, 'bin', 'node'));
      } catch (e) {
        try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) {}
        if (movedOld) { try { fs.renameSync(old, target); } catch (_) {} }
        throw e;
      }
      try { if (fs.existsSync(old)) fs.rmSync(old, { recursive: true, force: true }); } catch (_) {}
      save({ nodeBin: path.join(target, 'bin', 'node') });
      log('Node 已更新：' + NODE_RUNTIME_TAG);
      return path.join(target, 'bin', 'node');
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }
  }

  async function check() {
    if (state.running) return snapshot();
    const c = await resolve();
    const v = (await buf(`https://raw.githubusercontent.com/${repo}/${c}/VERSION`, 4096)).toString().trim();
    save({ latest: v, latestCommit: c, available: newer(v, readVersion()), checkedAt: Date.now(), ok: null });
    return snapshot();
  }

  async function checkRunning() {
    const c = await resolve();
    const v = (await buf(`https://raw.githubusercontent.com/${repo}/${c}/VERSION`, 4096)).toString().trim();
    save({ latest: v, latestCommit: c, available: newer(v, readVersion()), checkedAt: Date.now() });
  }

  let promise = null;
  async function run(force) {
    let fd = null, tmp = null, backup = null;
    const existed = new Set();
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fd = acquireLock();
      save({ running: true, ok: null, phase: '检查版本', log: [], restartNeeded: false, restartIssued: false });
      log('开始更新，准备检查 GitHub 最新版本');
      await checkRunning();
      log('目标版本 v' + (state.latest || '?'));
      if (!state.available && !force) {
        log('当前已经是最新版');
        save({ running: false, ok: true, phase: '已是最新版' });
        return;
      }

      // 新版本使用 SQLite 简表，不能再回退 JSON。升级时先把运行时准备好，
      // 否则重启后旧 Node 会直接起不来。
      await ensureNodeRuntime();
      save({ phase: '下载代码' });
      log('下载代码包');

      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pro-update-'));
      const archive = path.join(tmp, 'src.tgz');
      fs.writeFileSync(archive, await buf(`https://codeload.github.com/${repo}/tar.gz/${state.latestCommit}`));
      save({ phase: '校验代码' });
      validateProArchive(archive, state.latest);
      log('代码包校验通过');

      const ext = path.join(tmp, 'ext');
      fs.mkdirSync(ext);
      spawnSync('tar', ['-xzf', archive, '-C', ext, '--no-same-owner', '--no-same-permissions']);
      const root = path.join(ext, fs.readdirSync(ext)[0]);

      backup = path.join(dataDir, 'update-backup-' + new Date().toISOString().replace(/[-:]/g, '').slice(0, 15));
      fs.mkdirSync(backup, { mode: 0o700 });
      save({ phase: '备份当前文件' });
      log('备份当前文件到 ' + path.basename(backup));
      for (const n of REQUIRED.concat(OPTIONAL)) {
        const p = path.join(baseDir, n);
        if (fs.existsSync(p)) {
          existed.add(n);
          copyInto(p, path.join(backup, n));
        }
      }

      const replaced = [];
      save({ phase: '替换文件' });
      log('替换程序文件');
      try {
        for (const n of REQUIRED.concat(OPTIONAL)) {
          const src = path.join(root, n);
          if (!fs.existsSync(src)) continue;
          const dst = path.join(baseDir, n);
          const t = path.join(path.dirname(dst), '.' + path.basename(n) + '.new');
          copyInto(src, t);
          fs.chmodSync(t, n === 'install.sh' ? 0o755 : 0o644);
          fs.renameSync(t, dst);
          replaced.push(n);
        }
      } catch (e) {
        for (const n of replaced.reverse()) {
          const b = path.join(backup, n), d = path.join(baseDir, n);
          if (existed.has(n)) copyInto(b, d);
          else try { fs.unlinkSync(d); } catch (_) {}
        }
        throw e;
      }

      save({
        running: false, ok: true, latest: state.latest, available: false,
        phase: '更新完成', restartNeeded: true, restartIssued: false
      });
      log('文件已更新到 v' + (state.latest || readVersion()));

      if (options.onUpdated) {
        // 必须先记为已发出：重启回调可能在返回前就把当前进程杀掉。
        save({ restartIssued: true, phase: '正在自动重启' });
        log('正在重启服务');
        let issued = false;
        try {
          issued = (await options.onUpdated(snapshot())) !== false;
        } catch (error) {
          log('自动重启失败: ' + error.message);
        }
        save({ restartIssued: issued, phase: issued ? '正在自动重启' : '更新完成，需手动重启' });
      }
    } catch (e) {
      log('更新失败: ' + e.message);
      save({ running: false, ok: false, phase: '更新失败', restartNeeded: false });
    } finally {
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
      if (fd !== null) try { fs.closeSync(fd); } catch (_) {}
      try { fs.unlinkSync(lockFile); } catch (_) {}
      promise = null;
    }
  }

  function start(force) {
    if (state.running || promise) throw Error('更新正在运行');
    // 同步进入 running，面板请求返回时就能立刻显示进度，避免误以为没点上。
    save({
      running: true, ok: null, phase: '准备更新', startedAt: Date.now(),
      log: [], restartNeeded: false, restartIssued: false
    });
    promise = Promise.resolve().then(() => run(!!force));
    return Object.assign(snapshot(), { accepted: true });
  }

  // 新进程启动后，如果版本已经等于 latest，说明那次重启已经完成；
  // 清掉持久化的 restartNeeded，避免面板永远显示“正在重启”。
  function settleRestartState() {
    if (!state.restartNeeded || !state.restartIssued || !state.latest) return;
    if (state.latest !== readVersion() || state.ok === false) return;
    save({ restartNeeded: false, restartIssued: false, phase: '更新完成', ok: true });
  }
  settleRestartState();

  return { snapshot, check, start, _wait: () => promise };
}

module.exports = {
  createUpdater: createProUpdater,
  createProUpdater,
  validateProArchive,
  scheduleAutoRestart,
  shellQuote,
  nodeRuntimeUrl,
  nodeRuntimeWorks,
  NODE_RUNTIME_VERSION
};
