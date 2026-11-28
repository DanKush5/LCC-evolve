// Single-instance launcher for `lc gui`: state file, reuse, detached start, one-time browser open, shortcut.
// Everything that touches the OS (spawn, browser, process checks) is injectable so tests never open a browser.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME, resolveConfig } from './config.mjs';
import { openBrowser } from './gui-http.mjs';

export const DEFAULT_PORT = 47821;
export const stateFile = (home = HOME) => path.join(home, 'state', 'gui.json');

export function readState(home = HOME) {
  try { return JSON.parse(fs.readFileSync(stateFile(home), 'utf8')); } catch { return null; }
}
export function writeState(home, st) {
  fs.mkdirSync(path.dirname(stateFile(home)), { recursive: true });
  fs.writeFileSync(stateFile(home), JSON.stringify(st, null, 2));
}
export function clearState(home = HOME, pid = null) {
  const st = readState(home);
  if (pid && st && st.pid !== pid) return;
  try { fs.rmSync(stateFile(home), { force: true }); } catch {}
}
export const guiUrl = st => `http://127.0.0.1:${st.port}/?t=${st.token}`;

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Is the recorded gui really ours and answering? (a stale file or a reused pid must not count)
export async function liveState(home = HOME, { alive = pidAlive, fetchFn = fetch } = {}) {
  const st = readState(home);
  if (!st || !st.port || !st.token || !alive(st.pid)) return null;
  try {
    const r = await fetchFn(`http://127.0.0.1:${st.port}/api/server`, { headers: { 'x-lc-token': st.token, authorization: 'Bearer ' + st.token }, signal: AbortSignal.timeout(1500) });
    if (r.status === 200 || r.status === 401) return st; // 401 = a gui is there; token header style differs
  } catch {}
  return null;
}

export function guiSettings(home = HOME) {
  let g = {};
  try { g = resolveConfig({ home }).gui || {}; } catch {}
  const port = Number.isInteger(g.port) && g.port >= 0 && g.port < 65536 ? g.port : DEFAULT_PORT;
  return { autoOpen: g.autoOpen !== false, port };
}

// Automatic opening is off for CI, tests, lc VMs, an opt-out env var, and anything not asked for on this machine's desktop.
export function autoOpenBlocked(env = process.env) {
  if (env.LC_NO_GUI || env.CI || env.NODE_TEST_CONTEXT || env.LC_VM || env.LC_VM_NAME) return 'LC_NO_GUI/CI/test/VM environment';
  return '';
}

// Start a detached gui (no browser) if none is live. Returns { st, started }.
export async function ensureRunning(home = HOME, { spawnFn = spawn, alive = pidAlive, fetchFn = fetch, waitMs = 8000, startedBy = 'lc gui' } = {}) {
  const live = await liveState(home, { alive, fetchFn });
  if (live) return { st: live, started: false };
  const lc = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lc.mjs');
  const p = spawnFn(process.execPath, [lc, 'gui', '--no-open', '--started-by', startedBy], { detached: true, stdio: 'ignore', windowsHide: true, cwd: home });
  p.on?.('error', () => {});
  p.unref?.();
  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    const st = readState(home);
    if (st && st.pid && alive(st.pid) && st.port) { const l = await liveState(home, { alive, fetchFn }); if (l) return { st: l, started: true }; }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`the gui did not start within ${Math.round(waitMs / 1000)} s; run \`lc gui\` in a terminal to see the error (port ${guiSettings(home).port} busy? set gui.port to another value with \`lc config set gui.port 0\`)`);
}

// Open at most once per lc server start. `serverKey` identifies that start (e.g. its pid/time).
export async function autoOpenAfterStart(home, { serverKey, startedBy = 'lc start', noGui = false, env = process.env, opener = openBrowser, ...inj } = {}) {
  if (noGui) return { skipped: '--no-gui' };
  if (!guiSettings(home).autoOpen) return { skipped: 'gui.autoOpen is false (lc config set gui.autoOpen true)' };
  const blocked = autoOpenBlocked(env);
  if (blocked) return { skipped: blocked };
  const { st } = await ensureRunning(home, { ...inj, startedBy });
  const key = String(serverKey ?? Date.now());
  if (st.openedFor === key) return { st, opened: false };
  opener(guiUrl(st));
  writeState(home, { ...readState(home), openedFor: key });
  return { st, opened: true };
}

// lc gui: reuse a live gui (print URL, open browser unless noOpen); otherwise return null so the caller serves in the foreground.
export async function reuseOrNull(home, { noOpen = false, opener = openBrowser, log = console.log, ...inj } = {}) {
  const st = await liveState(home, inj);
  if (!st) return null;
  const url = guiUrl(st);
  log(`lc gui already running: ${url}`);
  if (!noOpen) opener(url);
  return st;
}

// Windows: Desktop .cmd that runs `lc gui` (works from anywhere, reuses the running gui).
export function createShortcut(home = HOME, { desktop = path.join(process.env.USERPROFILE || '', 'Desktop'), log = console.log } = {}) {
  if (!fs.existsSync(desktop)) { log(`no Desktop folder at ${desktop}; pass --shortcut-dir <folder>`); return ''; }
  const lc = path.join(home, 'bin', 'lc.cmd');
  const file = path.join(desktop, 'LC Dashboard.cmd');
  fs.writeFileSync(file, `@echo off\r\nrem Opens the lc dashboard (reuses a running one).\r\n"${lc}" gui --detach\r\n`);
  log(`shortcut written: ${file}`);
  return file;
}

// lc stop: stop the gui that lc start launched (never a gui the user started in a terminal).
export function stopStarted(home = HOME, { kill = pid => process.kill(pid), alive = pidAlive, log = console.log } = {}) {
  const st = readState(home);
  if (!st) return false;
  if (st.startedBy === 'lc start' && alive(st.pid)) { try { kill(st.pid); log('stopped the lc gui'); } catch {} clearState(home, st.pid); return true; }
  return false;
}
