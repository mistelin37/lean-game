// LEAN GAME — 零依赖本地服务器（Node 内置模块即可运行）
// 启动：双击 start_game.bat（即 node server.js；服务器选端口、启动桥接、不自动打开浏览器）
//
// 验证通道：
//   浏览器 POST /verify-queue 递交完整 Lean 代码和光标行 → 服务器排队 → 本机 LSP 桥接
//   leangame_bridge.ps1 通过 GET /queue-next 领取任务，驱动常驻的 lean --server，
//   再 POST /verify-push 回传 { diagnostics, goal(光标行), endGoal(文件末尾), ms } → 浏览器轮询 /verify-result。
//   生命周期：页面打开时保持 GET /presence (SSE)；页面关闭约 8 秒后服务器自动退出，
//   并通过 /queue-next 的 {shutdown:true} 让桥接退出、关掉 lean --server。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SRC = __dirname;
const BASE_PORT = Number(process.env.PORT) || 8080;
const HOST = '127.0.0.1';
const VERIFY_TIMEOUT = 960000;
// 桥接协议版本：只服务新版 LSP 桥接，残留的旧版桥接（一次一个 lean 进程）拿不到任务。
const PROTO = 'lsp3';
const HTML = 'text/html; charset=utf-8';
const JSON_T = 'application/json; charset=utf-8';
const SETTINGS_FILE = path.join(ROOT, 'data', 'lean_settings.json');
const CUSTOM_LEVELS_FILE = path.join(ROOT, 'data', 'custom_levels.json');
const DEFAULT_DOWNLOAD_DIR = path.join(ROOT, 'lean');

// Lean 设置：可选已有 Lean 目录；下载目录默认是项目下的 lean 文件夹。
function loadSettings() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) || {}; } catch (e) {}
  const src = typeof s.leanDir === 'string' ? s.leanDir.trim() : '';
  const dl = typeof s.downloadDir === 'string' ? s.downloadDir.trim() : '';
  return { leanDir: src, downloadDir: dl || DEFAULT_DOWNLOAD_DIR };
}
let settings = loadSettings();

function saveSettings() {
  try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8'); } catch (e) {}
}

function loadCustomLevels() {
  try {
    const a = JSON.parse(fs.readFileSync(CUSTOM_LEVELS_FILE, 'utf8'));
    if (!Array.isArray(a)) return [];
    let changed = false;
    const out = a.filter(x => x && typeof x.goal === 'string' && x.goal.trim()).map(x => {
      if (!x.id) { x.id = 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); changed = true; }
      return {
        id: String(x.id),
        name: String(x.name || x.goal).trim(),
        goal: String(x.goal).trim(),
        summary: String(x.summary || '').trim(),
        custom: true,
      };
    });
    if (changed) try { fs.writeFileSync(CUSTOM_LEVELS_FILE, JSON.stringify(out, null, 2), 'utf8'); } catch (e) {}
    return out;
  } catch (e) { return []; }
}
function saveCustomLevels(a) {
  try { fs.writeFileSync(CUSTOM_LEVELS_FILE, JSON.stringify(a, null, 2), 'utf8'); return true; } catch (e) { return false; }
}
function leanSyntaxCheckCode(goal) {
  return 'theorem proof_target : ' + goal + ' := by\n  sorry\n';
}
function addCustomLevelFromSyntax(goal, summary, id) {
  const levels = loadCustomLevels();
  const entry = { id: id || ('c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)), name: goal, goal: goal, summary: summary, custom: true };
  const at = id ? levels.findIndex(x => x.id === id) : -1;
  if (at >= 0) levels[at] = entry; else levels.push(entry);
  return saveCustomLevels(levels);
}
function deleteCustomLevel(id) {
  const levels = loadCustomLevels();
  const at = levels.findIndex(x => x.id === id);
  if (at < 0) return false;
  levels.splice(at, 1);
  return saveCustomLevels(levels);
}

// 服务器启动时确保默认下载目录存在（项目下的 lean 文件夹）。
function ensureDefaultDownloadDir() {
  try { fs.mkdirSync(settings.downloadDir || DEFAULT_DOWNLOAD_DIR, { recursive: true }); } catch (e) {}
}

function resolveLeanExe(leanDir) {
  if (!leanDir) return '';
  const p = path.resolve(leanDir);
  const isFile = (() => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } })();
  const cands = isFile
    ? [p]
    : path.basename(p).toLowerCase() === 'bin'
      ? [path.join(p, 'lean.exe'), path.join(p, 'lean')]
      : [path.join(p, 'bin', 'lean.exe'), path.join(p, 'lean.exe'), path.join(p, 'lean')];
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return '';
}

function leanDirInfo(leanDir) {
  if (!leanDir) return { value: '', leanExe: '', exists: false, mathlib: false, mathlibDir: '' };
  let exists = false, mathlib = false, mathlibDir = '';
  let p = '';
  try { p = path.resolve(leanDir); exists = fs.existsSync(p); } catch (e) {}
  try {
    if (exists && fs.statSync(p).isDirectory()) {
      const hasLake = d => fs.existsSync(path.join(d, 'lakefile.lean')) || fs.existsSync(path.join(d, 'lakefile.toml'));
      if (hasLake(p)) {
        mathlib = true; mathlibDir = p;
      } else if (fs.existsSync(path.join(p, 'mathlib4')) && hasLake(path.join(p, 'mathlib4'))) {
        // Allow selecting the parent of an installed Mathlib, e.g. D:\software\lean.
        mathlib = true; mathlibDir = path.join(p, 'mathlib4');
      }
    }
  } catch (e) {}
  // For a Lake/Mathlib project, an available lake.exe is the authoritative
  // executable used for launching. For a plain Lean directory, lean.exe is.
  let leanExe = resolveLeanExe(leanDir);
  if (!leanExe) {
    try {
      for (const d of fs.readdirSync(p, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const exe = resolveLeanExe(path.join(p, d.name));
        if (exe) { leanExe = exe; break; }
      }
    } catch (e) {}
  }
  console.log('leanDirInfo', { leanDir, p, exists, leanExe, mathlib, mathlibDir });
  if (mathlib) {
    const lp = path.join(p, 'lake.exe');
    const bp = path.join(p, 'bin', 'lake.exe');
    if (fs.existsSync(lp)) leanExe = lp;
    else if (fs.existsSync(bp)) leanExe = bp;
  }
  return { value: leanDir, leanExe, exists, mathlib, mathlibDir };
}

// 通过 Windows 原生对话框选择路径，页面不再提供手输路径。
function pickPathWin(mode) {
  return new Promise((resolve) => {
    try {
      const ps = process.env.SystemRoot
        ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : 'powershell.exe';
      const picker = path.join(SRC, 'pick_folder.ps1');
      const child = spawn(ps, ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', picker], {
        windowsHide: false,
      });
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      const timer = setTimeout(() => {
        try { if (child.pid) child.kill(); } catch (e) {}
        resolve({ ok: false, error: '路径选择窗口没有响应。' });
      }, 120000);
      child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
      child.on('close', () => {
        clearTimeout(timer);
        const p = out.trim();
        if (!p) return resolve({ ok: false, error: err.trim() || 'cancelled' });
        resolve({ ok: true, path: p });
      });
    } catch (e) { resolve({ ok: false, error: e.message }); }
  });
}

﻿// 下载安装：Lean 内核与 Mathlib 分别安装到下载目录下的独立子目录。
// 固定版本与当前 Mathlib 项目（lean-toolchain = v4.36.0-rc1）匹配。
const LEAN_VERSION = '4.36.0-rc1';
const LEAN_FILE = 'lean-' + LEAN_VERSION + '-windows.zip';
const LEAN_MIRROR_URL = 'https://mirror.sjtu.edu.cn/elan/leanprover/lean4/releases/download/v' + LEAN_VERSION + '/' + LEAN_FILE;
const LEAN_GITHUB_URL = 'https://github.com/leanprover/lean4/releases/download/v' + LEAN_VERSION + '/' + LEAN_FILE;
const LEAN_DOWNLOAD_URLS = [LEAN_MIRROR_URL, LEAN_GITHUB_URL];
const MATHLIB_COMMIT = '5f7b4198d22a9c82e1c698a379334fe128095c82';
const MATHLIB_URLS = [
  'https://mirror.sjtu.edu.cn/git/lean4-packages/mathlib4/archive/' + MATHLIB_COMMIT + '.zip',
  'https://github.com/leanprover-community/mathlib4/archive/' + MATHLIB_COMMIT + '.zip',
  'https://github.com/leanprover-community/mathlib4/archive/refs/heads/master.zip',
];
function newInstallTask(kind) {
  return {
    kind, state: 'idle', progress: 0, downloaded: 0, total: 0, message: '',
    error: '', target: '', leanExe: '', mathlibDir: '', startedAt: 0,
  };
}
let leanDownload = Object.assign(newInstallTask('lean'), { message: '未开始' });
let mathlibDownload = Object.assign(newInstallTask('mathlib'), { message: '未开始' });
let downloadChild = null;
let downloadCancelled = false;
let downloadBusy = false;
let downloadGeneration = 0;
let downloadJobKind = 'lean';

function setDownload(kind, patch) { Object.assign(kind === 'mathlib' ? mathlibDownload : leanDownload, patch); }
function setDownloadIfCurrent(gen, kind, patch) {
  if (gen !== downloadGeneration || downloadCancelled) return false;
  setDownload(kind, patch);
  return true;
}
function findLeanExe(pathName) {
  if (!pathName) return '';
  const p = path.resolve(pathName);
  try { if (fs.statSync(p).isFile()) return path.basename(p).toLowerCase() === 'lean.exe' ? p : ''; } catch (e) {}
  for (const c of [path.join(p, 'bin', 'lean.exe'), path.join(p, 'lean.exe')]) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return '';
}
function findLeanInDir(dir) {
  if (!dir) return '';
  const p = path.resolve(dir);
  const direct = findLeanExe(p);
  if (direct) return direct;
  try {
    for (const d of fs.readdirSync(p, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const exe = findLeanExe(path.join(p, d.name));
      if (exe) return exe;
    }
  } catch (e) {}
  return '';
}
function findMathlibInDir(dir) {
  if (!dir) return '';
  const p = path.resolve(dir);
  const isMathlib = d => fs.existsSync(path.join(d, 'lakefile.lean')) || fs.existsSync(path.join(d, 'lakefile.toml'));
  if (isMathlib(p)) return p;
  try {
    for (const d of fs.readdirSync(p, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const sub = path.join(p, d.name);
      if (isMathlib(sub)) return sub;
    }
  } catch (e) {}
  return '';
}
function cancelDownload() {
  if (!downloadBusy) return { ok: true, cancelled: false };
  downloadCancelled = true;
  downloadGeneration++;
  if (downloadChild) { try { downloadChild.kill(); } catch (e) {} }
  const kind = downloadJobKind;
  setDownload(kind, { state: 'cancelled', message: '下载已中止。', error: '', progress: 0, downloaded: 0, total: 0 });
  // 让旧的任务异步流程尽快失效；新任务只能由明确点击按钮启动。
  downloadBusy = false;
  downloadChild = null;
  return { ok: true, cancelled: true };
}
function startDownload(kind) {
  if (downloadBusy) return { ok: false, error: '下载正在进行中。' };
  const dir = settings.downloadDir || DEFAULT_DOWNLOAD_DIR;
  downloadJobKind = kind;
  const gen = ++downloadGeneration;
  const existing = kind === 'mathlib' ? findMathlibInDir(dir) : findLeanInDir(dir);
  if (existing) {
    setDownload(kind, { state: 'done', progress: 100, message: kind === 'mathlib' ? '目标目录已有 Mathlib。' : '目标目录已有 Lean。', error: '', target: dir, leanExe: kind === 'lean' ? existing : '', mathlibDir: kind === 'mathlib' ? existing : '' });
    return { ok: true, already: true, leanExe: kind === 'lean' ? existing : undefined, mathlibDir: kind === 'mathlib' ? existing : undefined };
  }
  downloadBusy = true;
  downloadCancelled = false;
  setDownload(kind, { state: 'checking', progress: 0, downloaded: 0, total: 0, message: '正在检查下载目录…', error: '', target: dir, leanExe: '', mathlibDir: '', startedAt: Date.now() });
  fs.mkdirSync(dir, { recursive: true });
  const zipPath = path.join(os.tmpdir(), 'Lean Game v0.1_' + kind + '_' + process.pid + '.zip');
  const urls = kind === 'mathlib' ? MATHLIB_URLS : LEAN_DOWNLOAD_URLS;
  const label = kind === 'mathlib' ? 'Mathlib' : ('Lean ' + LEAN_VERSION);
  (async () => {
    try {
      let okDownload = false;
      for (const url of urls) {
        if (gen !== downloadGeneration || downloadCancelled || okDownload) break;
        setDownloadIfCurrent(gen, kind, { state: 'downloading', progress: 0, downloaded: 0, total: 0, message: '正在下载 ' + label + '…' });
        const worker = path.join(SRC, 'download_worker.js');
        const ok = await new Promise(resolve => {
          const child = spawn(process.execPath, ['--use-system-ca', worker, url, zipPath], { windowsHide: true });
          downloadChild = child;
          let buf = '';
          child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const j = JSON.parse(line); if (j.type === 'progress' || j.type === 'done') setDownloadIfCurrent(gen, kind, { downloaded: j.downloaded, total: j.total, progress: j.total ? Math.min(99, Math.floor(j.downloaded * 100 / j.total)) : 0 }); } catch (e2) {} } });
          child.on('error', () => resolve(false));
          child.on('close', code => { if (downloadChild === child) downloadChild = null; if (downloadCancelled || gen !== downloadGeneration) return resolve(false); resolve(code === 0); });
        });
        okDownload = ok;
      }
      if (gen !== downloadGeneration || downloadCancelled) return;
      if (!okDownload) throw new Error('下载 ' + label + ' 失败：所有下载源都不可用。');
      if (!downloadCancelled && gen === downloadGeneration) {
        setDownloadIfCurrent(gen, kind, { state: 'extracting', progress: 99, message: kind === 'mathlib' ? '正在解压 Mathlib…' : '正在解压 Lean…' });
        const ps = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
        const cmd = 'Expand-Archive -LiteralPath "' + zipPath.replace(/"/g, '`"') + '" -DestinationPath "' + dir.replace(/"/g, '`"') + '" -Force';
        await new Promise((resolve, reject) => { const child = spawn(ps, ['-NoProfile', '-Command', cmd], { windowsHide: true }); downloadChild = child; let err = ''; child.stderr.on('data', d => { err += d; }); child.on('error', reject); child.on('close', code => { if (downloadChild === child) downloadChild = null; if (downloadCancelled || gen !== downloadGeneration) return resolve(); code === 0 ? resolve() : reject(new Error('解压失败：' + (err.trim() || ('exit ' + code)))); }); });
      }
      if (gen !== downloadGeneration || downloadCancelled) return;
      try { fs.unlinkSync(zipPath); } catch (e) {}
      if (kind === 'mathlib') {
        const md = findMathlibInDir(dir);
        if (!md) throw new Error('解压完成，但没有找到 Mathlib 项目。');
        setDownloadIfCurrent(gen, kind, { state: 'done', progress: 100, downloaded: mathlibDownload.total, message: 'Mathlib 下载完成。', error: '', target: dir, mathlibDir: md });
      } else {
        const exe = findLeanInDir(dir);
        if (!exe) throw new Error('解压完成，但没有找到 lean.exe。');
        setDownloadIfCurrent(gen, kind, { state: 'done', progress: 100, downloaded: leanDownload.total, message: 'Lean 下载完成。', error: '', target: dir, leanExe: exe });
      }
    } catch (e) {
      try { fs.unlinkSync(zipPath); } catch (e2) {}
      if (!downloadCancelled && gen === downloadGeneration) setDownload(kind, { state: 'error', message: kind === 'mathlib' ? 'Mathlib 下载失败。' : 'Lean 下载失败。', error: e.message || String(e), target: dir });
    } finally {
      if (gen === downloadGeneration) {
        downloadBusy = false;
        downloadChild = null;
        downloadCancelled = false;
      }
    }
  })();
  return { ok: true, started: true };
}

const tasks = new Map();   // id -> { code, result, claimed, claimedAt, started }
let nextId = 1;
let bridgeSeen = 0;        // 最近一次收到桥接请求的时间（毫秒）
let bridgeChild = null;
let bridgePort = 0;
let bridgeStartedAt = 0;
let bridgeLeanExe = '';   // 最近一次交给桥接的 Lean 可执行文件（用于判断是否需要重启桥接）
let bridgeRestartTimer = null;
let bridgeExitStreak = 0;
const BRIDGE_RESTART_MIN = 1000;
const BRIDGE_RESTART_MAX = 10000;

function bridgeConnected() {
  if (Date.now() - bridgeSeen < 35000) return true;
  // waitForDiagnostics 可能让桥接合法地忙很久；此时不能误报“Lean 未连接”。
  const now = Date.now();
  for (const t of tasks.values()) {
    if (t.claimed && !t.result && now - (t.claimedAt || 0) < VERIFY_TIMEOUT) return true;
  }
  return false;
}

function refreshBridgeForSelectedEnv() {
  if (shuttingDown || !bridgePort) return;
  const info = leanDirInfo(settings.leanDir);
  const valid = !!(info.exists && (info.mathlib || info.leanExe));
  if (valid && !bridgeChild) startBridge(bridgePort);
  if (valid && bridgeChild && bridgeLeanExe !== (info.leanExe || info.mathlibDir)) {
    bridgeChild.kill();
    bridgeChild = null;
    startBridge(bridgePort);
  }
  if (!valid && bridgeChild) {
    // The selected folder no longer has a runnable environment.
    bridgeChild.kill();
    bridgeChild = null;
    bridgeSeen = 0;
    bridgeLeanExe = '';
  }
}

function requeueClaimedTasks() {
  for (const t of tasks.values()) {
    if (t.claimed && !t.result) {
      t.claimed = false;
      t.claimedAt = 0;
    }
  }
}

function scheduleBridgeRestart(reason) {
  if (shuttingDown || bridgeRestartTimer) return;
  bridgeExitStreak = Math.min(bridgeExitStreak + 1, 10);
  const delay = Math.min(BRIDGE_RESTART_MAX, BRIDGE_RESTART_MIN * Math.pow(2, bridgeExitStreak - 1));
  console.error('Lean 桥接异常退出（' + reason + '），' + delay + 'ms 后自动重启');
  bridgeRestartTimer = setTimeout(() => {
    bridgeRestartTimer = null;
    startBridge(bridgePort);
  }, delay);
}

function loseBridge(child, reason) {
  if (bridgeChild !== child) return;
  bridgeChild = null;
  bridgeSeen = 0;
  if (shuttingDown) return;
  requeueClaimedTasks();
  // 跑稳一段时间后发生偶发崩溃时，重新从最短退避开始。
  if (Date.now() - bridgeStartedAt > 15000) bridgeExitStreak = 0;
  scheduleBridgeRestart(reason);
}


// Windows PowerShell 5.1 的 ConvertFrom-Json 可能把非 ASCII 字符变成 '?'。
// 桥接协议中的代码文本用 \uXXXX 转义发送，PowerShell 解码后再交给 Lean。
function bridgeJson(v) {
  return JSON.stringify(v).replace(/[^\x00-\x7F]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function enqueue(code, line) {
  const id = 'v' + (nextId++) + '_' + Date.now().toString(36);
  tasks.set(id, { code: String(code), line: (line == null ? null : Number(line)), result: null, claimed: false, claimedAt: 0, started: Date.now() });
  return id;
}
function enqueueForSyntaxCheck(code, goal, summary, editIndex) {
  const id = enqueue(code, 0);
  const t = tasks.get(id);
  t.syntaxCheck = true;
  t.customGoal = String(goal || '').trim();
  t.customSummary = String(summary || '').trim();
  t.customEditId = editIndex == null ? null : String(editIndex);
  return id;
}

function sendAsciiJson(res, obj) {
  const body = JSON.stringify(obj).replace(/[^\x00-\x7F]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return send(res, 200, JSON_T, body);
}

function send(res, status, type, body) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 4e6) req.destroy(); });
    req.on('end', () => resolve(body));
  });
}
function json(res, obj) { send(res, 200, JSON_T, JSON.stringify(obj)); }

/* ---------------- 生命周期：关闭浏览器页面 = 自动停止服务 ----------------
 * 页面打开时会建立一条 GET /presence 的 SSE 长连接（只要标签页还开着就一直连着，
 * 切到后台标签页也不会断）。所有页面连接都断开（关标签页/关浏览器）并持续
 * PRESENCE_GRACE 毫秒后，服务器自动退出；服务器退出时通过 /queue-next 的
 * {shutdown:true} 响应，让 LSP 桥接结束 lean --server 并退出。
 * 刷新页面时连接断开后很快重连，不会误触发退出。
 * 如果启动后一直没有任何页面连上（浏览器没打开），NO_BROWSER_TIMEOUT 后也会退出。
 */
const PRESENCE_GRACE = 8000;
const NO_BROWSER_TIMEOUT = 10 * 60 * 1000;
const presence = new Set();
let presenceTimer = null;
let hadPresence = false;
let shuttingDown = false;

function armPresenceShutdown() {
  if (shuttingDown || !hadPresence || presence.size > 0) return;
  if (presenceTimer) clearTimeout(presenceTimer);
  presenceTimer = setTimeout(() => {
    presenceTimer = null;
    if (!shuttingDown && hadPresence && presence.size === 0) shutdown('browser page closed');
  }, PRESENCE_GRACE);
}

function shutdown(reason, immediate = false) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('shutting down: ' + reason);
  if (bridgeRestartTimer) { clearTimeout(bridgeRestartTimer); bridgeRestartTimer = null; }
  for (const r of presence) {
    try { r.end(); } catch (e) {}
  }
  presence.clear();
  // 给桥接一个机会在 /queue-next 里看到 shuttingDown 并退出（它会顺带关掉 lean --server）。
  // 页面点「退出」时 immediate=true：直接结束服务与桥接，不再等 1 秒。
  const finish = () => {
    try { server.close(); } catch (e) {}
    // 桥接可能正忙着一次很长的检查而没来得及领取 shutdown；服务窗口关闭后不要留下孤儿进程。
    if (bridgeChild) { try { bridgeChild.kill(); } catch (e) {} }
    setTimeout(() => process.exit(0), immediate ? 50 : 300);
  };
  if (immediate) finish();
  else setTimeout(finish, 1000);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    return send(res, 200, HTML, fs.readFileSync(path.join(SRC, 'index.html')));
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    return json(res, { ok: true, app: 'Lean Game v0.1' });
  }
  if (req.method === 'GET' && url.pathname === '/bridge-status') {
    const info = leanDirInfo(settings.leanDir);
    const envOk = !!(info.exists && (info.mathlib || info.leanExe));
    return json(res, {
      connected: bridgeConnected(),
      envOk,
      envText: !info.value ? '未选择 Lean 文件夹'
        : !info.exists ? '所选 Lean 文件夹不存在'
        : info.mathlib ? '使用 Mathlib / Lake 项目'
        : info.leanExe ? '使用独立 Lean'
        : '所选文件夹中没有 lean.exe 或 Mathlib 项目',
    });
  }
  // 封面「退出」：先结束本机后台服务（包括 Bridge/Lean），再由页面关闭窗口。
  if (req.method === 'POST' && url.pathname === '/shutdown') {
    send(res, 200, JSON_T, JSON.stringify({ ok: true, shuttingDown: true }));
    setTimeout(() => shutdown('exit requested', true), 20);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/lean-download') {
    return json(res, startDownload('lean'));
  }
  if (req.method === 'POST' && url.pathname === '/mathlib-download') {
    return json(res, startDownload('mathlib'));
  }
  if (req.method === 'POST' && url.pathname === '/lean-download-cancel') {
    return json(res, cancelDownload());
  }
  if (req.method === 'GET' && url.pathname === '/lean-download-status') {
    return json(res, Object.assign({}, leanDownload, { active: downloadBusy }));
  }
  if (req.method === 'GET' && url.pathname === '/mathlib-download-status') {
    return json(res, Object.assign({}, mathlibDownload, { active: downloadBusy }));
  }
  // 通过本地系统对话框选择路径；页面只显示结果，不允许手输路径。
  if (req.method === 'POST' && url.pathname === '/pick-path') {
    const body = await readBody(req);
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    const picked = await pickPathWin('folder');
    if (picked && picked.ok && picked.path) {
      const info = leanDirInfo(picked.path);
      picked.leanDirExists = info.exists;
      picked.leanIsMathlib = info.mathlib;
      picked.leanExe = info.leanExe;
    }
    return json(res, picked);
  }
  if (req.method === 'POST' && url.pathname === '/lean-recheck') {
    refreshBridgeForSelectedEnv();
    const info = leanDirInfo(settings.leanDir);
    return json(res, {
      ok: true,
      leanDir: info.value,
      leanExe: info.leanExe,
      leanDirExists: info.exists,
      leanIsMathlib: info.mathlib,
      mathlibDir: info.mathlibDir,
      connected: bridgeConnected(),
    });
  }
  if (req.method === 'GET' && url.pathname === '/lean-settings') {
    const info = leanDirInfo(settings.leanDir);
    return json(res, {
      leanDir: info.value,
      leanExe: info.leanExe,
      leanDirExists: info.exists,
      leanIsMathlib: info.mathlib,
      mathlibDir: info.mathlibDir,
      downloadDir: settings.downloadDir,
      defaultDownloadDir: DEFAULT_DOWNLOAD_DIR,
      bridgeConnected: bridgeConnected(),
    });
  }
  if (req.method === 'POST' && url.pathname === '/lean-settings') {
    const body = await readBody(req);
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    const next = Object.assign({}, settings);
    if (typeof j.leanDir === 'string') next.leanDir = j.leanDir.trim();
    if (typeof j.downloadDir === 'string') next.downloadDir = j.downloadDir.trim() || DEFAULT_DOWNLOAD_DIR;
    settings = next;
    ensureDefaultDownloadDir();
    saveSettings();
    // 设置改变后重启桥接，让所选 Mathlib 项目或 Lean 路径立即生效。
    if (bridgeChild) {
      bridgeChild.kill();
      bridgeLeanExe = '';
    }
    const info = leanDirInfo(settings.leanDir);
    if (info && info.exists && (info.mathlib || info.leanExe) && bridgePort && !bridgeChild) {
      startBridge(bridgePort);
    }
    return json(res, {
      ok: true,
      leanDir: info.value,
      leanExe: info.leanExe,
      leanDirExists: info.exists,
      leanIsMathlib: info.mathlib,
      mathlibDir: info.mathlibDir,
      downloadDir: settings.downloadDir,
      defaultDownloadDir: DEFAULT_DOWNLOAD_DIR,
    });
  }
  // 页面打开期间的「存在」连接；断开意味着标签页/浏览器被关闭。
  if (req.method === 'GET' && url.pathname === '/presence') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': hello\n\n');
    presence.add(res);
    hadPresence = true;
    if (presenceTimer) { clearTimeout(presenceTimer); presenceTimer = null; }
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 15000);
    let gone = false;
    const drop = () => {
      if (gone) return;
      gone = true;
      clearInterval(ping);
      presence.delete(res);
      if (presence.size === 0) armPresenceShutdown();
    };
    req.on('close', drop);
    res.on('close', drop);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/custom-levels') {
    return json(res, { levels: loadCustomLevels() });
  }
  if (req.method === 'POST' && url.pathname === '/custom-levels/delete') {
    const body = await readBody(req);
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    const ok = deleteCustomLevel(j.id);
    return json(res, { ok, error: ok ? '' : '找不到要删除的自定义关卡。', levels: loadCustomLevels() });
  }
  if (req.method === 'POST' && url.pathname === '/custom-levels') {
    const body = await readBody(req);
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    const goal = String(j.goal || '').trim();
    const summary = String(j.summary || '').trim();
    if (!goal) return json(res, { ok: false, error: '请输入命题的 Lean 表述。' });
    if (!summary) return json(res, { ok: false, error: '请输入简介。' });
    if (bridgeConnected() && bridgeChild) {
      // 先提交给 Lean：确认定理头 + 命题 + sorry 能通过解析/语法的前置检查。
      // 这个检查不要求命题被证明，只确认它是合法的 Lean 命题目标。
      const id = enqueueForSyntaxCheck(leanSyntaxCheckCode(goal), goal, summary, j.id);
      return json(res, { ok: true, checking: true, id: id });
    }
    return json(res, { ok: false, error: 'Lean 桥接未连接，无法检测语法。' });
  }
  if (req.method === 'POST' && url.pathname === '/verify-queue') {
    const body = await readBody(req);
    let code = '', line = null;
    try {
      const j = JSON.parse(body);
      code = j.code || '';
      if (j.line != null) line = Number(j.line);
    } catch (e) {}
    return json(res, { id: enqueue(code, line) });
  }
  if (req.method === 'GET' && url.pathname === '/verify-result') {
    const id = url.searchParams.get('id') || '';
    const t = tasks.get(id);
    if (!t) return json(res, { done: true, error: '任务不存在（服务器可能已重启）' });
    if (t.result) {
      tasks.delete(id);
      if (t.syntaxCheck) {
        const r = Object.assign({}, t.result);
        const diags = Array.isArray(r.diagnostics) ? r.diagnostics : [];
        // 只拦截语法/解析错误；类型错误（例如未知类型、实例解析失败）仍然
        // 是玩家可以修改的关卡内容，不应阻止创建关卡。
        const syntaxErrors = diags.filter(d => d && Number(d.severity) === 1 && /expected token|unexpected token|unexpected end of input|syntax|parse|invalid syntax/i.test(String(d.message || '')));
        if (syntaxErrors.length) {
          return json(res, { done: true, ok: false, error: String(syntaxErrors[0].message || '命题语法检查未通过。'), diagnostics: syntaxErrors });
        }
        if (r.error) return json(res, { done: true, ok: false, error: String(r.error) });
        const saved = addCustomLevelFromSyntax(t.customGoal, t.customSummary, t.customEditId);
        return json(res, { done: true, ok: true, error: '', levels: loadCustomLevels(), saved: saved });
      }
      return json(res, Object.assign({ done: true }, t.result));
    }
    if (Date.now() - t.started > VERIFY_TIMEOUT) {
      tasks.delete(id);
      return json(res, { done: true, error: '验证超时：Lean 桥接没有回应。请确认启动器已运行、桥接仍在运行（日志见项目目录 logs 下的 leangame_bridge_*.err.log）。' });
    }
    return json(res, { done: false });
  }
  // ---- 桥接：长轮询领取任务 + 回推结果 ----
  if (req.method === 'GET' && url.pathname === '/queue-next') {
    // 只服务新版（LSP）桥接。旧版桥接没有 proto 参数，会被 404 拒绝，
    // 不会领走任务，也不会让 /bridge-status 误报在线。
    if (url.searchParams.get('proto') !== PROTO) {
      return send(res, 404, 'text/plain; charset=utf-8', 'old bridge protocol; restart start_game.bat');
    }
    if (shuttingDown) return sendAsciiJson(res, { shutdown: true });
    if (!bridgeChild) return json(res, {});
    bridgeSeen = Date.now();
    const deadline = Date.now() + 25000;
    const tryNext = () => {
      if (shuttingDown) return json(res, { shutdown: true });
      // 旧桥接进程的请求在异常退出后可能还悬着；不要让它再领走任务。
      if (!bridgeChild) return json(res, {});
      for (const [id, t] of tasks) {
        if (t.result || t.claimed) continue;
        t.claimed = true;
        t.claimedAt = Date.now();
        return sendAsciiJson(res, { id, code: t.code, line: t.line });
      }
      if (Date.now() < deadline) return setTimeout(tryNext, 100);
      return json(res, {});
    };
    return tryNext();
  }
  if (req.method === 'POST' && url.pathname === '/verify-push') {
    const body = await readBody(req);
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    // 旧版桥接推送的是 {id, exit, raw, ms}，没有 proto；直接忽略，避免结果被污染。
    if (j.proto !== PROTO) return json(res, { ok: true, ignored: true });
    bridgeSeen = Date.now();
    const t = tasks.get(j.id);
    if (t) {
      // 桥接通过 LSP 返回 { diagnostics, goal, endGoal, ms } 或 { error }，这里原样转交给页面。
      const r = Object.assign({}, j);
      delete r.id;
      t.result = r;
    }
    return json(res, { ok: true });
  }
  send(res, 404, 'text/plain; charset=utf-8', 'Not found');
});

/* ---------------- 启动：选空闲端口 → 起服务器 → 起 LSP 桥接 ---------------- */
function pickFreePort(start, done) {
  let port = start;
  const last = start + 80;
  const tryNext = () => {
    if (port > last) return done(0);
    const probe = net.createServer();
    probe.once('error', () => { port++; tryNext(); });
    probe.listen(port, HOST, () => probe.close(() => done(port)));
  };
  tryNext();
}

function startBridge(port) {
  if (shuttingDown || bridgeChild) return;
  bridgePort = port;
  bridgeStartedAt = Date.now();
  try {
    const ps = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';
    const bridge = path.join(SRC, 'leangame_bridge.ps1');
    // 桥接日志与临时文档放在项目目录下，避免 %TEMP% 被沙箱/权限策略拒绝写入。
    const logDir = path.join(ROOT, 'logs');
    try { fs.mkdirSync(logDir, { recursive: true }); } catch (e) {}
    const dir = path.join(logDir, 'bridge');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
    const base = path.join(logDir, 'leangame_bridge_' + stamp + '_' + process.pid);
    const outFd = fs.openSync(base + '.log', 'a');
    const errFd = fs.openSync(base + '.err.log', 'a');
    const leanInfo = leanDirInfo(settings.leanDir);
    const leanExe = leanInfo.leanExe || resolveLeanExe(settings.leanDir);
    const mathlibDir = leanInfo.mathlib ? leanInfo.mathlibDir : '';
    if (!leanInfo.exists || (!mathlibDir && !leanExe)) {
      console.log('Lean 文件夹未检测到可行环境，桥接不启动：' + (leanInfo.value || '未选择'));
      return;
    }
    bridgeLeanExe = leanExe || mathlibDir;
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', bridge, '-Port', String(port), '-Dir', dir];
    if (leanExe) args.push('-LeanExe', leanExe);
    if (mathlibDir) args.push('-MathlibDir', mathlibDir);
    const child = spawn(ps, args, {
      cwd: ROOT, stdio: ['ignore', outFd, errFd], windowsHide: true,
    });
    bridgeChild = child;
    console.log('Lean 桥接已启动（pid ' + child.pid + '）');
    child.on('error', (err) => {
      // spawn 失败时通常没有 pid；运行期普通 error 事件不代表进程已经退出。
      if (child.pid == null || child.exitCode !== null || child.signalCode !== null) {
        loseBridge(child, 'spawn error: ' + err.message);
      } else {
        console.error('Lean 桥接进程错误：' + err.message);
      }
    });
    child.on('exit', (code, signal) => {
      loseBridge(child, 'exit code=' + code + (signal ? ', signal=' + signal : ''));
    });
    child.unref();
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  } catch (e) {
    console.error('无法启动 Lean 桥接：' + e.message);
    scheduleBridgeRestart('spawn failed: ' + e.message);
  }
}

pickFreePort(BASE_PORT, (port) => {
  if (!port) {
    console.error('找不到空闲端口（' + BASE_PORT + ' 起 80 个都不可用）');
    process.exit(1);
  }
  server.once('error', (err) => {
    console.error('无法监听端口 ' + port + '：' + err.message);
    process.exit(1);
  });
  server.listen(port, HOST, () => {
    console.log('LEAN GAME 已启动: http://localhost:' + port);
    ensureDefaultDownloadDir();
    startBridge(port);
    // 兜底：启动后一直没有浏览器页面连上时，也会自动退出，避免留下无人使用的服务。
    const bootAt = Date.now();
    setInterval(() => {
      if (!shuttingDown && !hadPresence && Date.now() - bootAt > NO_BROWSER_TIMEOUT) {
        shutdown('no browser ever connected');
      }
    }, 30000);
  });
});


