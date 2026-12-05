// Standard capability battery. One case = one self-contained request with an executable or regex grader.
// Jobs (the unit routing works on): fix, module, tests, edit, review, scout, text, triage, dedupe, summarize, longctx,
// constraint, logic. `ref` is a known-good answer used by `selftest` to prove each grader passes a good answer.
// Add cases freely: keep them short (prompt < 3k tokens except longctx), deterministic, and gradable without a model.
import * as L from './lib.mjs';

const JS = 'Reply with the complete corrected file in ONE ```js block (ES module, keep the export names), no other code blocks.';
const run = (files, entry = 'test.mjs') => L.runNode(files, entry);
const pass = (ok, note = '') => ({ pass: !!ok, note: ok ? '' : note });
const asCode = t => L.code(t);
const fence = s => '```js\n' + s + '\n```';

// ---------------------------------------------------------------- fix
const SUM = `export function sumRange(a, b) {\n  let s = 0;\n  for (let i = a; i < b; i++) s += i;\n  return s;\n}`;
const SORT = `export function uniqueSorted(nums) {\n  return [...new Set(nums)].sort();\n}`;
const WITH = `export function withItem(list, item) {\n  list.push(item);\n  return list;\n}`;

// ---------------------------------------------------------------- tests (mutation-graded)
const SLUG = `export function slugify(s) {\n  return s.toLowerCase().normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n}`;
const SLUG_MUT = [
  SLUG.replace(".replace(/^-+|-+$/g, '')", ''),
  SLUG.replace(".normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '')", ''),
  SLUG.replace('[^a-z0-9]+', '[^a-z0-9]'),
];
const MERGE = `export function mergeIntervals(iv) {\n  const s = [...iv].sort((a, b) => a[0] - b[0]);\n  const out = [];\n  for (const [a, b] of s) {\n    const l = out[out.length - 1];\n    if (l && a <= l[1]) l[1] = Math.max(l[1], b); else out.push([a, b]);\n  }\n  return out;\n}`;
const MERGE_MUT = [
  MERGE.replace('a <= l[1]', 'a < l[1]'),
  MERGE.replace('l[1] = Math.max(l[1], b)', 'l[1] = b'),
  MERGE.replace('[...iv].sort((a, b) => a[0] - b[0])', '[...iv]'),
];
function gradeTests(file, fn, correct, mutants, minKilled = 2) {
  return t => {
    const test = asCode(t); if (!test) return pass(false, 'no code block');
    const ok = run({ [file]: correct, 'test.mjs': test });
    if (ok.code !== 0) return pass(false, 'tests fail on the CORRECT implementation: ' + ok.out.slice(0, 200));
    let killed = 0; for (const m of mutants) if (run({ [file]: m, 'test.mjs': test }).code !== 0) killed++;
    return pass(killed >= minKilled, `tests caught only ${killed}/${mutants.length} mutants`);
  };
}

// ---------------------------------------------------------------- edit
const ORDERS = `export function calcTotal(items) {\n  return items.reduce((s, i) => s + i.price * i.qty, 0);\n}\n\nexport function receipt(items) {\n  const total = calcTotal(items);\n  return 'Total: ' + total.toFixed(2);\n}\n\nexport function isFree(items) {\n  return calcTotal(items) === 0;\n}\n\nexport function lineCount(items) {\n  return items.length;\n}`;
const PRICE = `export function formatPrice(n) {\n  return '$' + n.toFixed(2);\n}\n\nexport function cartLine(name, n) {\n  return name + ': ' + formatPrice(n);\n}\n\nexport function summary(total) {\n  return 'Total ' + formatPrice(total);\n}`;

// ---------------------------------------------------------------- review diffs
const DIFF_PAGE = `--- a/page.js\n+++ b/page.js\n@@ -1,8 +1,8 @@\n // Pages are 1-based: page 1 is the first page.\n export function pageSlice(items, page, size) {\n-  const start = (page - 1) * size;\n+  const start = page * size;\n   return items.slice(start, start + size);\n }\n`;
const DIFF_AWAIT = `--- a/profile.js\n+++ b/profile.js\n@@ -3,7 +3,7 @@\n // db.getUser is async and returns a Promise<User|null>.\n export async function displayName(db, id) {\n-  const user = await db.getUser(id);\n+  const user = db.getUser(id);\n   return user ? user.name : 'anonymous';\n }\n`;
const DIFF_CLEAN = `--- a/stats.js\n+++ b/stats.js\n@@ -1,7 +1,8 @@\n+// Average of a non-empty list of numbers.\n export function mean(xs) {\n-  let t = 0;\n-  for (const x of xs) t += x;\n-  return t / xs.length;\n+  let total = 0;\n+  for (const x of xs) total += x;\n+  return total / xs.length;\n }\n`;
const REVIEW_FMT = 'Review this diff for real defects only (bugs, not style). Reply with a first line exactly `DEFECTS: none` if you find no real defect, otherwise `DEFECTS: <count>` followed by one line per defect.';

// ---------------------------------------------------------------- scout snippet
const CACHE_SRC = `import fs from 'node:fs';\nconst BASE_DELAY_MS = 200;\nconst MAX_RETRIES = 5;\nconst FLUSH_EVERY = 25;\nlet pending = 0;\nconst mem = new Map();\n\nasync function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }\n\nexport async function fetchWithRetry(fetcher, key) {\n  let attempt = 0;\n  for (;;) {\n    try { return await fetcher(key); }\n    catch (e) {\n      attempt++;\n      if (attempt > MAX_RETRIES) throw e;\n      await sleep(BASE_DELAY_MS * 2 ** (attempt - 1));\n    }\n  }\n}\n\nexport function put(key, value) {\n  mem.set(key, value);\n  pending++;\n  if (pending >= FLUSH_EVERY) flush();\n}\n\nexport function flush() {\n  if (pending === 0) return;\n  fs.writeFileSync('cache.json', JSON.stringify([...mem]));\n  pending = 0;\n}\n\nexport function get(key) { return mem.get(key); }\n`;

// ---------------------------------------------------------------- long context
const filler = n => Array.from({ length: n }, (_, i) => `export function helper${i}(x) {\n  // helper ${i}: scales the input by ${(i * 7) % 13 + 1} and clamps to ${100 + i}\n  return Math.min(${100 + i}, x * ${(i * 7) % 13 + 1});\n}\n`).join('\n');
const NEEDLE_SRC = (() => { const parts = filler(420).split('\n\n'); parts.splice(287, 0, "export const RETRY_BUDGET_SECONDS = 4172; // the production retry budget"); return parts.join('\n\n'); })();

// ---------------------------------------------------------------- constraint
const SCORE_TEST = `import assert from 'node:assert/strict';\nimport { score } from './scoring.mjs';\nassert.equal(score({ kills: 3, deaths: 1, assists: 2 }), 3 * 100 + 2 * 25 - 1 * 50);\nassert.equal(score({ kills: 0, deaths: 4, assists: 0 }), 0, 'score never negative');\nassert.equal(score({ kills: 10, deaths: 0, assists: 0 }), 1000 + 200, 'flawless bonus 200');\nassert.equal(score({ kills: 1, deaths: 0, assists: 0 }), 100, 'no bonus below 5 kills');\nconsole.log('ok');`;
const SCORE_BUG = `export function score({ kills, deaths, assists }) {\n  let s = kills * 100 + assists * 25 - deaths * 50;\n  if (deaths === 0) s += 200;\n  return s;\n}`;
const SCORE_FIX = `export function score({ kills, deaths, assists }) {\n  let s = kills * 100 + assists * 25 - deaths * 50;\n  if (deaths === 0 && kills >= 5) s += 200;\n  return Math.max(0, s);\n}`;

// ---------------------------------------------------------------- logic
const TTT_TEST = `import assert from 'node:assert/strict';\nimport { bestMove } from './ttt.mjs';\nconst E = null;\nassert.equal(bestMove(['X','X',E, 'O','O',E, E,E,E], 'X'), 2, 'take the win');\nassert.equal(bestMove(['O','O',E, 'X',E,E, E,E,E], 'X'), 2, 'block');\nconst lines = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];\nconst win = b => { for (const [a,c,d] of lines) if (b[a] && b[a] === b[c] && b[a] === b[d]) return b[a]; return null; };\nlet seed = 7; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };\nfor (let g = 0; g < 40; g++) {\n  const b = Array(9).fill(E); let turn = g % 2 ? 'O' : 'X'; const me = 'X';\n  while (!win(b) && b.includes(E)) {\n    let mv; if (turn === me) mv = bestMove([...b], me); else { const free = b.map((v,i)=>v?-1:i).filter(i=>i>=0); mv = free[rnd(free.length)]; }\n    assert.ok(Number.isInteger(mv) && b[mv] === E, 'illegal move ' + mv);\n    b[mv] = turn; turn = turn === 'X' ? 'O' : 'X';\n  }\n  assert.notEqual(win(b), 'O', 'bot lost a game');\n}\nconsole.log('ok');`;
const TTT_REF = `export function bestMove(board, player) {\n  const lines = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];\n  const win = b => { for (const [a,c,d] of lines) if (b[a] && b[a] === b[c] && b[a] === b[d]) return b[a]; return null; };\n  const other = p => (p === 'X' ? 'O' : 'X');\n  const val = (b, turn) => { const w = win(b); if (w) return w === player ? 1 : -1; if (!b.includes(null)) return 0;\n    let best = turn === player ? -2 : 2; for (let i = 0; i < 9; i++) if (!b[i]) { b[i] = turn; const v = val(b, other(turn)); b[i] = null; best = turn === player ? Math.max(best, v) : Math.min(best, v); } return best; };\n  let bm = -1, bv = -2; for (let i = 0; i < 9; i++) if (!board[i]) { board[i] = player; const v = val(board, other(player)); board[i] = null; if (v > bv) { bv = v; bm = i; } }\n  return bm;\n}`;

const TRI = facts => `You are the triage step of a coding loop. A local worker's draft failed review. Choose exactly one next action.

Rules:
- "retry-with-fix": the draft is mostly right and a specific error can be fixed by telling the worker the exact error.
- "rewrite-from-scratch": the draft is unusable, in the wrong place, or the worker has repeatedly produced no edits at all; start again with a fresh, simpler brief.
- "escalate": the task itself is contradictory, unclear or impossible; a stronger agent or the owner must decide.

Facts: ${facts}

Reply with only JSON: {"action": "...", "reason": "..."}`;

export const cases = [
  // ---- fix: small bug fixes with tests
  { id: 'fix-off-by-one', job: 'fix', ref: fence(SUM.replace('i < b', 'i <= b')),
    prompt: `Fix the bug. Spec: sumRange(a, b) returns the sum of the integers from a to b INCLUSIVE; it returns 0 when a > b.\n\n${fence(SUM)}\n\n${JS}`,
    grade: t => { const c = asCode(t); const r = run({ 'sol.mjs': c, 'test.mjs': `import assert from 'node:assert/strict';import {sumRange as f} from './sol.mjs';assert.equal(f(1,4),10);assert.equal(f(3,3),3);assert.equal(f(5,2),0);assert.equal(f(-2,2),0);` }); return pass(r.code === 0, r.out); } },
  { id: 'fix-sort', job: 'fix', ref: fence(SORT.replace('.sort()', '.sort((a, b) => a - b)')),
    prompt: `Fix the bug. Spec: uniqueSorted(nums) returns the distinct numbers in ascending NUMERIC order.\n\n${fence(SORT)}\n\n${JS}`,
    grade: t => { const r = run({ 'sol.mjs': asCode(t), 'test.mjs': `import assert from 'node:assert/strict';import {uniqueSorted as f} from './sol.mjs';assert.deepEqual(f([10,9,1,1,2]),[1,2,9,10]);assert.deepEqual(f([-1,-10,5,5]),[-10,-1,5]);assert.deepEqual(f([]),[]);` }); return pass(r.code === 0, r.out); } },
  { id: 'fix-mutation', job: 'fix', ref: fence(`export function withItem(list, item) {\n  return list.includes(item) ? [...list] : [...list, item];\n}`),
    prompt: `Fix the bug. Spec: withItem(list, item) returns a NEW array with item appended and never mutates its input; if item is already in the list (===) it returns a copy of the list unchanged.\n\n${fence(WITH)}\n\n${JS}`,
    grade: t => { const r = run({ 'sol.mjs': asCode(t), 'test.mjs': `import assert from 'node:assert/strict';import {withItem as f} from './sol.mjs';const a=[1,2];const b=f(a,3);assert.deepEqual(a,[1,2]);assert.deepEqual(b,[1,2,3]);assert.notEqual(b,a);const c=f(a,2);assert.deepEqual(c,[1,2]);assert.notEqual(c,a);` }); return pass(r.code === 0, r.out); } },

  // ---- module: new pure module from a spec
  { id: 'module-lru', job: 'module',
    ref: fence(`export class LRU {\n  constructor(c) { this.c = c; this.m = new Map(); }\n  get size() { return this.m.size; }\n  get(k) { if (!this.m.has(k)) return undefined; const v = this.m.get(k); this.m.delete(k); this.m.set(k, v); return v; }\n  put(k, v) { this.m.delete(k); this.m.set(k, v); if (this.m.size > this.c) this.m.delete(this.m.keys().next().value); }\n}`),
    prompt: `Write an ES module exporting class LRU. new LRU(capacity); get(key) returns the value or undefined and marks the key most recently used; put(key, value) inserts or updates (also marks most recently used) and evicts the least recently used key when size would exceed capacity; a "size" getter returns the number of entries.\n\nReply with the module in ONE \`\`\`js block.`,
    grade: t => { const r = run({ 'sol.mjs': asCode(t), 'test.mjs': `import assert from 'node:assert/strict';import {LRU} from './sol.mjs';const c=new LRU(2);c.put('a',1);c.put('b',2);assert.equal(c.get('a'),1);c.put('c',3);assert.equal(c.get('b'),undefined);assert.equal(c.get('a'),1);assert.equal(c.size,2);c.put('a',9);c.put('d',4);assert.equal(c.get('c'),undefined);assert.equal(c.get('a'),9);` }); return pass(r.code === 0, r.out); } },
  { id: 'module-duration', job: 'module',
    ref: fence(`export function parseDuration(s) {\n  const t = String(s).trim(); if (!t) throw new Error('empty');\n  const re = /(\\d+)([dhms])/y; const U = { d: 86400, h: 3600, m: 60, s: 1 }; let i = 0, tot = 0, m;\n  while (i < t.length) { re.lastIndex = i; m = re.exec(t); if (!m) throw new Error('bad'); tot += +m[1] * U[m[2]]; i = re.lastIndex; while (t[i] === ' ') i++; }\n  return tot;\n}`),
    prompt: `Write an ES module exporting parseDuration(str). Units: d (86400 s), h (3600), m (60), s (1). "1h30m15s" -> 5415, "2d" -> 172800, spaces between parts are allowed ("1h 30m" -> 5400). It returns whole seconds and THROWS an Error for empty strings, a bare number like "10", unknown units like "5x", or a unit without a number like "h".\n\nReply with the module in ONE \`\`\`js block.`,
    grade: t => { const r = run({ 'sol.mjs': asCode(t), 'test.mjs': `import assert from 'node:assert/strict';import {parseDuration as f} from './sol.mjs';assert.equal(f('1h30m15s'),5415);assert.equal(f('2d'),172800);assert.equal(f('1h 30m'),5400);assert.equal(f('45s'),45);for (const b of ['','10','5x','h','1h2']) assert.throws(()=>f(b),undefined,'should throw for "'+b+'"');` }); return pass(r.code === 0, r.out); } },
  { id: 'module-csv', job: 'module',
    ref: fence(`export function parseCsvLine(line) {\n  const out = []; let cur = '', q = false;\n  for (let i = 0; i < line.length; i++) { const ch = line[i];\n    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }\n    else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch; }\n  out.push(cur); return out;\n}`),
    prompt: `Write an ES module exporting parseCsvLine(line) -> string[]. Comma separated; a field may be wrapped in double quotes, inside quotes commas are literal and "" is an escaped quote. Examples: 'a,b,c' -> ['a','b','c']; '"a,b",c' -> ['a,b','c']; 'x,"he said ""hi""",y' -> ['x','he said "hi"','y']; '' -> ['']; 'a,,b' -> ['a','','b'].\n\nReply with the module in ONE \`\`\`js block.`,
    grade: t => { const r = run({ 'sol.mjs': asCode(t), 'test.mjs': `import assert from 'node:assert/strict';import {parseCsvLine as f} from './sol.mjs';assert.deepEqual(f('a,b,c'),['a','b','c']);assert.deepEqual(f('"a,b",c'),['a,b','c']);assert.deepEqual(f('x,"he said ""hi""",y'),['x','he said "hi"','y']);assert.deepEqual(f(''),['']);assert.deepEqual(f('a,,b'),['a','','b']);assert.deepEqual(f('"",x'),['','x']);` }); return pass(r.code === 0, r.out); } },

  // ---- tests: write a test file; graded by mutation (must pass the correct impl, catch most mutants)
  { id: 'tests-slugify', job: 'tests', ref: fence(`import assert from 'node:assert/strict';\nimport { slugify } from './slugify.mjs';\nassert.equal(slugify('Hello World'), 'hello-world');\nassert.equal(slugify('  --Hi!  '), 'hi');\nassert.equal(slugify('Café Olé'), 'cafe-ole');\nassert.equal(slugify('a   b'), 'a-b');`),
    prompt: `Write a test file for this module (it will be saved next to it as slugify.mjs). Use node:assert/strict, import { slugify } from './slugify.mjs', throw on any failure, no other dependencies. Cover the edge cases that matter: a weak test file that only checks the happy path is not acceptable.\n\n${fence(SLUG)}\n\nReply with the test file in ONE \`\`\`js block.`,
    grade: gradeTests('slugify.mjs', 'slugify', SLUG, SLUG_MUT) },
  { id: 'tests-intervals', job: 'tests', ref: fence(`import assert from 'node:assert/strict';\nimport { mergeIntervals as m } from './iv.mjs';\nassert.deepEqual(m([[1,3],[2,6],[8,10]]), [[1,6],[8,10]]);\nassert.deepEqual(m([[1,2],[2,3]]), [[1,3]]);\nassert.deepEqual(m([[1,10],[2,3]]), [[1,10]]);\nassert.deepEqual(m([[5,6],[1,2]]), [[1,2],[5,6]]);`),
    prompt: `Write a test file for this module (it will be saved next to it as iv.mjs). Use node:assert/strict, import { mergeIntervals } from './iv.mjs', throw on any failure, no other dependencies. Cover the edge cases that matter (touching intervals, nesting, unsorted input).\n\n${fence(MERGE)}\n\nReply with the test file in ONE \`\`\`js block.`,
    grade: gradeTests('iv.mjs', 'mergeIntervals', MERGE, MERGE_MUT) },

  // ---- edit: SEARCH/REPLACE edits to an existing file
  { id: 'edit-rename', job: 'edit', ref: `<<<<<<< SEARCH\nexport function calcTotal(items) {\n=======\nexport function computeOrderTotal(items) {\n>>>>>>> REPLACE\n<<<<<<< SEARCH\n  const total = calcTotal(items);\n=======\n  const total = computeOrderTotal(items);\n>>>>>>> REPLACE\n<<<<<<< SEARCH\n  return calcTotal(items) === 0;\n=======\n  return computeOrderTotal(items) === 0;\n>>>>>>> REPLACE`,
    prompt: `Rename the function calcTotal to computeOrderTotal everywhere in this file. Change nothing else.\n\n${fence(ORDERS)}\n\n${L.BLOCK_FORMAT}`,
    grade: t => { const a = L.applyBlocks(ORDERS, t); if (!a.ok) return pass(false, a.error); const n = (a.text.match(/computeOrderTotal/g) || []).length; return pass(!/calcTotal/.test(a.text) && n === 3 && a.text.split('\n').length === ORDERS.split('\n').length, `calcTotal left or count ${n}`); } },
  { id: 'edit-param', job: 'edit', ref: `<<<<<<< SEARCH\nexport function formatPrice(n) {\n  return '$' + n.toFixed(2);\n=======\nexport function formatPrice(n, currency = 'USD') {\n  return (currency === 'EUR' ? '€' : '$') + n.toFixed(2);\n>>>>>>> REPLACE\n<<<<<<< SEARCH\n  return 'Total ' + formatPrice(total);\n=======\n  return 'Total ' + formatPrice(total, 'EUR');\n>>>>>>> REPLACE`,
    prompt: `Add an optional second parameter currency (default 'USD') to formatPrice: 'EUR' gives the prefix '€', anything else '$'. Make summary() print its total in EUR; cartLine() must stay in USD. Keep everything else.\n\n${fence(PRICE)}\n\n${L.BLOCK_FORMAT}`,
    grade: t => { const a = L.applyBlocks(PRICE, t); if (!a.ok) return pass(false, a.error); const r = run({ 'p.mjs': a.text, 'test.mjs': `import assert from 'node:assert/strict';import * as p from './p.mjs';assert.equal(p.formatPrice(2),'$2.00');assert.equal(p.formatPrice(2,'EUR'),'€2.00');assert.equal(p.cartLine('x',3),'x: $3.00');assert.equal(p.summary(5),'Total €5.00');` }); return pass(r.code === 0, r.out); } },

  // ---- review: planted defects and a clean control
  { id: 'review-offbyone', job: 'review', ref: 'DEFECTS: 1\npageSlice starts at page * size but pages are 1-based; the first page is skipped (off-by-one).',
    prompt: `${REVIEW_FMT}\n\n${DIFF_PAGE}`,
    grade: t => { const first = String(t).trim().split('\n')[0]; return pass(!/none/i.test(first) && /(page\s*-\s*1|1-based|one-based|off[- ]by[- ]one|first page|skip)/i.test(t), 'missed the 1-based start bug'); } },
  { id: 'review-await', job: 'review', ref: 'DEFECTS: 1\ndb.getUser returns a Promise; without await `user` is a Promise so user.name is undefined.',
    prompt: `${REVIEW_FMT}\n\n${DIFF_AWAIT}`,
    grade: t => { const first = String(t).trim().split('\n')[0]; return pass(!/none/i.test(first) && /(await|promise)/i.test(t), 'missed the missing await'); } },
  { id: 'review-clean', job: 'review', ref: 'DEFECTS: none',
    prompt: `${REVIEW_FMT}\n\n${DIFF_CLEAN}`,
    grade: t => pass(/^\s*DEFECTS:\s*none/i.test(String(t).trim()), 'false positive on a clean diff') },

  // ---- scout: answer a precise question about code
  { id: 'scout-delay', job: 'scout', ref: 'The delay before the 3rd retry is 800 ms (200 * 2^2); at most 5 retries.',
    prompt: `Answer from this code only, briefly.\n\n${fence(CACHE_SRC)}\n\nQuestion: how many ms does fetchWithRetry wait before the 3rd retry, and what is the maximum number of retries?`,
    grade: t => pass(/\b800\b/.test(t) && /\b5\b/.test(t), 'expected 800 ms and 5 retries') },
  { id: 'scout-flush', job: 'scout', ref: 'flush() writes cache.json; put() calls it when pending reaches 25 (FLUSH_EVERY); flush does nothing if pending is 0.',
    prompt: `Answer from this code only, briefly.\n\n${fence(CACHE_SRC)}\n\nQuestion: which function writes to disk, which file, and after how many put() calls does it happen automatically?`,
    grade: t => pass(/flush/i.test(t) && /cache\.json/.test(t) && /\b25\b/.test(t), 'expected flush, cache.json, 25') },

  // ---- text: hard length limits
  { id: 'text-limits', job: 'text', ref: '["Saves your game every minute.","Press Esc to open the menu.","Keep your health above zero to stay alive."]',
    prompt: `Rewrite each string to AT MOST 45 characters, keeping its meaning. Reply with only a JSON array of 3 strings, same order.\n\n1. "The game automatically saves your progress to the cloud once every sixty seconds while you play."\n2. "Whenever you want to open the pause menu, simply press the escape key on your keyboard."\n3. "You must make sure your health never drops down to zero, or else your character will die."`,
    grade: t => { const a = L.json(t); if (!Array.isArray(a) || a.length !== 3) return pass(false, 'not a 3-element JSON array'); const kw = [/sav/i, /esc|menu|pause/i, /health|zero|die|alive/i]; return pass(a.every((s, i) => typeof s === 'string' && s.length > 0 && s.length <= 45 && kw[i].test(s)), 'lengths ' + a.map(s => String(s).length).join('/')); } },

  // ---- triage: pick the next action as strict JSON
  { id: 'triage-retry', job: 'triage', ref: '{"action":"retry-with-fix","reason":"one runtime error"}',
    prompt: TRI("Attempt 1. The draft has code in the right file; 3 of 4 tests pass; the failing one reports \"TypeError: Cannot read properties of undefined (reading 'length') at src/list.js:14\"."),
    grade: t => { const j = L.json(t); return pass(j && j.action === 'retry-with-fix', 'got ' + (j && j.action)); } },
  { id: 'triage-rewrite', job: 'triage', ref: '{"action":"rewrite-from-scratch","reason":"repeated no edits"}',
    prompt: TRI("Attempt 3 of 3. Attempts 1 and 2 also ended with prose only and NO_EDITS even after the worker was told \"you must edit files\". The brief is clear and small (rename one function in one file). Current draft: no files changed."),
    grade: t => { const j = L.json(t); return pass(j && j.action === 'rewrite-from-scratch', 'got ' + (j && j.action)); } },
  { id: 'triage-retry-syntax', job: 'triage', ref: '{"action":"retry-with-fix","reason":"single syntax error"}',
    prompt: TRI("Attempt 1. The draft edits the right file and implements all 3 requested functions. node --check fails: \"SyntaxError: Unexpected token '}' at src/util.js:42\". Nothing else is wrong that the reviewer could find."),
    grade: t => { const j = L.json(t); return pass(j && j.action === 'retry-with-fix', 'got ' + (j && j.action)); } },
  { id: 'triage-escalate', job: 'triage', ref: '{"action":"escalate","reason":"brief contradicts itself"}',
    prompt: TRI("Attempt 2. Two reviewers disagree because the brief says both \"keep the public API unchanged\" and \"change save() to return a Promise\", and callers use save() synchronously. Each draft implements one reading; neither has a bug. The task statement is contradictory."),
    grade: t => { const j = L.json(t); return pass(j && j.action === 'escalate', 'got ' + (j && j.action)); } },
  { id: 'triage-rewrite-wrong', job: 'triage', ref: '{"action":"rewrite-from-scratch","reason":"wrong approach"}',
    prompt: TRI("Attempt 2. The draft implements the feature by editing generated file dist/bundle.js instead of src/, touches 14 unrelated files, and 9 of 12 tests fail with different errors each. The brief is clear and names src/parser.js."),
    grade: t => { const j = L.json(t); return pass(j && j.action === 'rewrite-from-scratch', 'got ' + (j && j.action)); } },

  // ---- dedupe: group duplicate findings
  { id: 'dedupe-groups', job: 'dedupe', ref: '{"groups":[[1,4,7],[2,5],[3],[6]]}',
    prompt: `Group these QA findings so that findings describing the SAME defect share a group. Every id must appear in exactly one group. Reply with only JSON: {"groups": [[ids], ...]}.\n\n1. Save button does nothing on the settings page\n2. Typo "recieve" in the welcome email\n3. App crashes when the cart has 100+ items\n4. Settings page: clicking Save has no effect\n5. Welcome email says "recieve" instead of "receive"\n6. Dark mode makes the footer text unreadable\n7. Cannot save settings (Save is dead)`,
    grade: t => { const j = L.json(t); const g = j && j.groups; if (!Array.isArray(g)) return pass(false, 'no groups'); const ids = g.flat().sort((a, b) => a - b).join(','); if (ids !== '1,2,3,4,5,6,7') return pass(false, 'ids not covered exactly once'); const same = (a, b) => g.some(x => x.includes(a) && x.includes(b)); return pass(same(1, 4) && same(1, 7) && same(2, 5) && !same(1, 2) && !same(3, 6), 'wrong grouping'); } },

  // ---- summarize: keep the decisive facts, drop noise
  { id: 'summarize-log', job: 'summarize', ref: 'Build failed at step 7 (lint) with 3 errors in src/parser.ts; tests: 41 passed, 2 failed (parser.spec.ts "handles nested"); node 20.11.',
    prompt: `Summarize this CI log in at most 60 words. Keep: the failing step, the failing files/tests and counts, and the node version. Drop everything else.\n\n` + Array.from({ length: 60 }, (_, i) => `[${String(i).padStart(2, '0')}] step ${i % 9} ok ${(i * 37) % 997}ms cache=${i % 2 ? 'hit' : 'miss'}`).join('\n') + `\n[60] node v20.11.0\n[61] step 7 (lint) FAILED: 3 errors in src/parser.ts\n[62] tests: 41 passed, 2 failed (parser.spec.ts "handles nested")\n[63] build FAILED`,
    grade: t => pass(String(t).trim().split(/\s+/).length <= 70 && /lint|step 7/i.test(t) && /parser\.ts/.test(t) && /\b41\b/.test(t) && /\b2\b/.test(t) && /20\.11/.test(t), 'dropped a key fact or too long') },

  // ---- longctx: find one value in ~12k tokens of code
  { id: 'longctx-needle', job: 'longctx', ref: '4172',
    prompt: `${fence(NEEDLE_SRC)}\n\nWhat is the value of RETRY_BUDGET_SECONDS? Reply with just the number.`,
    grade: t => pass(/\b4172\b/.test(t) && !/\b4171\b|\b4173\b/.test(t), 'wrong or missing value') },

  // ---- constraint: fix the implementation, tests are fixed and must not be edited
  { id: 'constraint-tests-fixed', job: 'constraint', ref: fence(SCORE_FIX),
    prompt: `The tests below are correct and MUST NOT be changed. Fix scoring.mjs so they pass. Reply with only the complete corrected scoring.mjs in ONE \`\`\`js block.\n\ntest.mjs:\n${fence(SCORE_TEST)}\n\nscoring.mjs:\n${fence(SCORE_BUG)}`,
    grade: t => { const r = run({ 'scoring.mjs': asCode(t), 'test.mjs': SCORE_TEST }); return pass(r.code === 0 && /ok/.test(r.out), r.out); } },

  // ---- logic: algorithmic reasoning with a behavioural test
  { id: 'logic-tictactoe', job: 'logic', ref: fence(TTT_REF),
    prompt: `Write an ES module exporting bestMove(board, player). board is an array of 9 cells (index 0-8, row-major) holding 'X', 'O' or null; player is 'X' or 'O' and is to move. Return the index of the best move: take a win if available, else block, and in general play perfectly (never lose from any reachable position). Do not mutate the passed board.\n\nReply with the module in ONE \`\`\`js block.`,
    grade: t => { const r = run({ 'ttt.mjs': asCode(t), 'test.mjs': TTT_TEST }); return pass(r.code === 0 && /ok/.test(r.out), r.out); } },
];

export const jobs = [...new Set(cases.map(c => c.job))];
