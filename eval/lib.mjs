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
// Run files in a scratch dir: files = {name: content}; entry = file to run with node. -> {code, out}
export function runNode(files, entry, timeoutMs = 15000) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-eval-'));
  try {
    fs.writeFileSync(path.join(d, 'package.json'), '{"type":"module"}');
    for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(d, n), c);
    const r = spawnSync(NODE, [entry], { cwd: d, encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
    return { code: r.status === null ? 124 : r.status, out: ((r.stdout || '') + (r.stderr || '')).slice(0, 1500) };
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
