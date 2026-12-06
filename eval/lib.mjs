// Helpers for the standard model-eval battery: answer parsing and executable graders. No dependencies.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const NODE = process.execPath;

// All fenced code blocks of an answer, as [{lang, body}]
export function blocks(text) {
  const out = []; const re = /```([A-Za-z0-9_-]*)[^\n]*\n([\s\S]*?)```/g; let m;
  while ((m = re.exec(String(text)))) out.push({ lang: m[1].toLowerCase(), body: m[2] });
  return out;
}
// The code to grade: the longest js/ts/mjs block, else the longest block, else the raw text if it looks like code.
export function code(text) {
  const bs = blocks(text); if (!bs.length) return /\bexport\b|\bfunction\b|=>/.test(text) ? String(text) : '';
  const js = bs.filter(b => /^(js|javascript|mjs|ts|typescript|node|)$/.test(b.lang));
  const pool = js.length ? js : bs; return pool.sort((a, b) => b.body.length - a.body.length)[0].body;
}
// First JSON value in the text (object or array), tolerant of fences and prose around it.
export function json(text) {
  const t = String(text); const cands = [...blocks(t).map(b => b.body), t];
  for (const c of cands) {
    for (const open of ['{', '[']) {
      const i = c.indexOf(open); if (i < 0) continue; const close = open === '{' ? '}' : ']';
      for (let j = c.lastIndexOf(close); j > i; j = c.lastIndexOf(close, j - 1)) { try { return JSON.parse(c.slice(i, j + 1)); } catch {} }
    }
  }
  return null;
}
// Run ONE node entry file inside `dir` under Node's permission model (verified by test/sandbox.test.mjs on this node): fs read AND write
// limited to dir, no child processes, no workers, no addons, no network (--allow-net not given), no imports from outside dir. The child env is
// scrubbed (no keys/tokens: only what node needs), cwd = dir, V8 heap capped, hard timeout (+ taskkill of the tree), output capped at 1 MB.
// Model-written code is only ever executed through this function. Remaining open: CPU use within the timeout, disk filling inside dir (a temp dir
// deleted afterwards), and reading node's own install files is not needed so it is not granted. -> {status, out, timedOut}
export function sandboxExec(dir, entry, args = [], timeoutMs = 15000) {
  const d = path.resolve(dir);
  const env = { PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || '', TEMP: d, TMP: d, NODE_OPTIONS: '' };
  const r = spawnSync(NODE, ['--permission', '--allow-fs-read=' + d, '--allow-fs-write=' + d, '--max-old-space-size=256', entry, ...args], { cwd: d, env, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1 << 20, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const timedOut = r.status === null && (r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGKILL');
  if (r.status === null && r.pid) { try { spawnSync('taskkill', ['/PID', String(r.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {} }
  return { status: r.status === null ? 124 : r.status, out: ((r.stdout || '') + (r.stderr || '')).slice(0, 1500), full: (r.stdout || '') + (r.stderr || ''), timedOut };
}
// Run files in a scratch dir: files = {name: content}; entry = file to run with node. -> {code, out}
export function runNode(files, entry, timeoutMs = 15000) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-eval-'));
  try {
    fs.writeFileSync(path.join(d, 'package.json'), '{"type":"module"}');
    for (const [n, c] of Object.entries(files)) { const p = path.resolve(d, n); if (!p.startsWith(d)) continue; fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); }
    const r = sandboxExec(d, entry, [], timeoutMs);
    return { code: r.status, out: r.out };
  } finally { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}
// SEARCH/REPLACE blocks (aider style). Every SEARCH must match exactly once. -> {ok, text, error}
export function applyBlocks(src, answer) {
  const re = /<{5,9} SEARCH\r?\n([\s\S]*?)\r?\n={5,9}\r?\n([\s\S]*?)\r?\n?>{5,9} REPLACE/g; let m, text = src, n = 0;
  while ((m = re.exec(String(answer)))) {
    const [, s, r] = m; const idx = text.indexOf(s);
    if (idx < 0) return { ok: false, error: 'SEARCH text not found: ' + s.slice(0, 60) };
    if (text.indexOf(s, idx + 1) >= 0) return { ok: false, error: 'SEARCH text matches more than once: ' + s.slice(0, 60) };
    text = text.slice(0, idx) + r + text.slice(idx + s.length); n++;
  }
  return n ? { ok: true, text } : { ok: false, error: 'no SEARCH/REPLACE blocks' };
}
export const BLOCK_FORMAT = 'Reply ONLY with SEARCH/REPLACE blocks, each exactly in this form (SEARCH must match the file text exactly and be unique):\n<<<<<<< SEARCH\n<exact existing lines>\n=======\n<new lines>\n>>>>>>> REPLACE';
