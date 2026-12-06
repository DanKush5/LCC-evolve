// PRACTICAL battery: nine repo-style tasks of the kind lc workers really get. Files are inline in the prompt; the model
// has to follow an existing convention, work across several files, fix a bug from a failing-test log, migrate a pattern,
// write tests, review a diff with planted flaws, or turn a messy API sample into an adapter. Each case has an executable
// grader (fraction of hidden checks, pass = score >= 0.7) AND is judged by eval/judge.mjs (an LLM, blind, with rubric).
// Run: node eval/run.mjs run --suite practical --label X [--think off|low|high]
import * as L from './lib.mjs';

const harness = (imports, checks) => `${imports}\nimport assert from 'node:assert/strict';\nlet ok = 0, n = 0;\nconst t = (fn) => { n++; try { fn(); ok++; } catch (e) {} };\nconst ta = async (fn) => { n++; try { await fn(); ok++; } catch (e) {} };\n${checks}\nconsole.log('SCORE ' + ok + '/' + n);`;
const scoreOf = (r, need) => {
  const m = /SCORE (\d+)\/(\d+)/.exec(r.out); if (!m) return { pass: false, score: 0, note: 'did not run: ' + r.out.slice(0, 160) };
  const score = +m[1] / +m[2]; return { pass: score >= need, score: +score.toFixed(2), note: `score ${m[1]}/${m[2]}` };
};
const gradeScore = (file, test, need = 0.7, extra = {}) => async text => {
  const code = L.code(text); if (!code) return { pass: false, score: 0, note: 'no code block' };
  return scoreOf(L.runNode({ ...extra, [file]: code, 'test.mjs': test }, 'test.mjs', 20000), need);
};
const filesOf = text => { const files = {}; for (const b of L.blocks(text)) { const m = /^\s*\/\/\s*FILE:\s*([\w.-]+)\s*\n/.exec(b.body); if (m) files[m[1]] = b.body.slice(m[0].length); } return files; };
const gradeFiles = (names, test, need = 0.7, extra = {}) => async text => {
  const files = filesOf(text); const miss = names.filter(n => !files[n]); if (miss.length) return { pass: false, score: 0, note: 'missing file block(s): ' + miss.join(', ') };
  return scoreOf(L.runNode({ ...extra, ...files, 'test.mjs': test }, 'test.mjs', 20000), need);
};
const fence = s => '```js\n' + s + '\n```';
const named = (n, s) => '```js\n// FILE: ' + n + '\n' + s + '\n```';
const JSB = 'Reply with the complete file in ONE ```js block (ES module, exactly the exports named), no other code blocks.';

// ================================================================ prac-convention: add a CLI command following the repo's pattern
const REG = `const commands = new Map();
export function register(name, { usage, run }) { commands.set(name, { usage, run }); }
// Returns the process exit code. run() may return 'usage' (-> usage line, 64), a number (exit code) or nothing (0).
export function dispatch(argv, out = console.log) {
  const [name, ...args] = argv;
  const cmd = commands.get(name);
  if (!cmd) { out('unknown command: ' + name); return 2; }
  const code = cmd.run(args, out);
  if (code === 'usage') { out('usage: ' + cmd.usage); return 64; }
  return code ?? 0;
}`;
const SUMC = `import { register } from './registry.mjs';

register('sum', { usage: 'sum <n> [<n>...]', run(args, out) {
  if (!args.length) return 'usage';
  const nums = args.map(Number);
  if (nums.some(Number.isNaN)) { out('error: not a number'); return 1; }
  out(String(nums.reduce((a, b) => a + b, 0)));
} });`;
const UPPERC = `import { register } from './registry.mjs';

register('upper', { usage: 'upper <text...>', run(args, out) {
  if (!args.length) return 'usage';
  out(args.join(' ').toUpperCase());
} });`;
const STATS_REF = `import { register } from './registry.mjs';

register('stats', { usage: 'stats [--median] <n> [<n>...]', run(args, out) {
  const median = args[0] === '--median';
  const rest = median ? args.slice(1) : args;
  if (!rest.length) return 'usage';
  const nums = rest.map(Number);
  if (nums.some(Number.isNaN)) { out('error: not a number'); return 1; }
  const sorted = [...nums].sort((a, b) => a - b);
  const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
  let line = 'count=' + nums.length + ' min=' + sorted[0] + ' max=' + sorted[sorted.length - 1] + ' mean=' + mean.toFixed(2);
  if (median) { const m = sorted.length >> 1; const v = sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2; line += ' median=' + v.toFixed(2); }
  out(line);
} });`;
const STATS_T = harness(`import { dispatch } from './registry.mjs';\nimport './sum.mjs';\nimport './upper.mjs';\nimport './stats.mjs';`, `
const go = argv => { const o = []; const code = dispatch(argv, s => o.push(s)); return { o, code }; };
t(() => assert.deepEqual(go(['stats', '1', '2', '3', '4']), { o: ['count=4 min=1 max=4 mean=2.50'], code: 0 }));
t(() => assert.deepEqual(go(['stats', '5']), { o: ['count=1 min=5 max=5 mean=5.00'], code: 0 }));
t(() => assert.deepEqual(go(['stats', '-3', '-1']), { o: ['count=2 min=-3 max=-1 mean=-2.00'], code: 0 }));
t(() => assert.deepEqual(go(['stats', '10', '2', '33']), { o: ['count=3 min=2 max=33 mean=15.00'], code: 0 }));
t(() => assert.deepEqual(go(['stats', '--median', '3', '1', '2']), { o: ['count=3 min=1 max=3 mean=2.00 median=2.00'], code: 0 }));
t(() => assert.deepEqual(go(['stats', '--median', '1', '2', '3', '4']), { o: ['count=4 min=1 max=4 mean=2.50 median=2.50'], code: 0 }));
t(() => assert.deepEqual(go(['stats']), { o: ['usage: stats [--median] <n> [<n>...]'], code: 64 }));
t(() => assert.deepEqual(go(['stats', '--median']), { o: ['usage: stats [--median] <n> [<n>...]'], code: 64 }));
t(() => assert.deepEqual(go(['stats', 'a', '2']), { o: ['error: not a number'], code: 1 }));
t(() => assert.deepEqual(go(['stats', '--median', '1', 'x']), { o: ['error: not a number'], code: 1 }));
t(() => assert.deepEqual(go(['sum', '1', '2']), { o: ['3'], code: 0 }));
t(() => assert.deepEqual(go(['upper', 'ab', 'c']), { o: ['AB C'], code: 0 }));
t(() => assert.deepEqual(go(['nope']), { o: ['unknown command: nope'], code: 2 }));
t(() => assert.deepEqual(go(['stats', '1.5', '2.5']), { o: ['count=2 min=1.5 max=2.5 mean=2.00'], code: 0 }));`);

// ================================================================ prac-tests: write tests that catch mutants
const INV = `// Inventory of stock per SKU.
// add(sku, qty) / remove(sku, qty): qty must be a positive integer, else RangeError('qty must be a positive integer').
// remove throws Error('insufficient stock') if qty is more than what is on hand (removing exactly what is on hand is fine);
// a SKU whose stock reaches 0 disappears from skus().
// count(sku) -> units on hand (0 if unknown). skus() -> SKUs with stock, sorted.
// lowStock(threshold) -> SKUs whose stock is <= threshold, sorted.
export function createInventory() {
  const stock = new Map();
  return {
    add(sku, qty) {
      if (!Number.isInteger(qty) || qty <= 0) throw new RangeError('qty must be a positive integer');
      stock.set(sku, (stock.get(sku) || 0) + qty);
    },
    remove(sku, qty) {
      if (!Number.isInteger(qty) || qty <= 0) throw new RangeError('qty must be a positive integer');
      const have = stock.get(sku) || 0;
      if (qty > have) throw new Error('insufficient stock');
      if (qty === have) stock.delete(sku); else stock.set(sku, have - qty);
    },
    count(sku) { return stock.get(sku) || 0; },
    lowStock(threshold) { return [...stock].filter(([, q]) => q <= threshold).map(([s]) => s).sort(); },
    skus() { return [...stock.keys()].sort(); },
  };
}`;
const INV_MUT = [
  INV.replace('qty <= 0', 'qty < 0'),
  INV.replace('qty > have', 'qty >= have'),
  INV.replace('if (qty === have) stock.delete(sku); else stock.set(sku, have - qty);', 'stock.set(sku, have - qty);'),
  INV.replace('q <= threshold', 'q < threshold'),
  INV.replace('.map(([s]) => s).sort()', '.map(([s]) => s)'),
  INV.replace('!Number.isInteger(qty) || qty <= 0', 'qty <= 0'),
];
const INV_REF = `import assert from 'node:assert/strict';
import { createInventory } from './inventory.mjs';
const inv = createInventory();
assert.equal(inv.count('a'), 0);
inv.add('a', 3); inv.add('a', 2); assert.equal(inv.count('a'), 5);
assert.throws(() => inv.add('a', 0), RangeError);
assert.throws(() => inv.add('a', 1.5), RangeError);
assert.throws(() => inv.add('a', -1), RangeError);
inv.remove('a', 2); assert.equal(inv.count('a'), 3);
assert.throws(() => inv.remove('a', 4), /insufficient/);
assert.throws(() => inv.remove('zzz', 1), /insufficient/);
assert.throws(() => inv.remove('a', 0), RangeError);
inv.remove('a', 3); assert.equal(inv.count('a'), 0); assert.deepEqual(inv.skus(), []);
inv.add('c', 1); inv.add('b', 5); inv.add('a', 5);
assert.deepEqual(inv.lowStock(5), ['a', 'b', 'c']);
assert.deepEqual(inv.lowStock(4), ['c']);
assert.deepEqual(inv.skus(), ['a', 'b', 'c']);`;
const gradeInvTests = async text => {
  const test = L.code(text); if (!test) return { pass: false, score: 0, note: 'no code block' };
  const ok = L.runNode({ 'inventory.mjs': INV, 'test.mjs': test }, 'test.mjs');
  if (ok.code !== 0) return { pass: false, score: 0, note: 'tests fail on the CORRECT implementation: ' + ok.out.slice(0, 200) };
  let killed = 0; for (const m of INV_MUT) if (L.runNode({ 'inventory.mjs': m, 'test.mjs': test }).code !== 0) killed++;
  const score = +(killed / INV_MUT.length).toFixed(2); return { pass: killed >= 4, score, note: `tests caught ${killed}/${INV_MUT.length} mutants` };
};

// ================================================================ prac-bugfix-log: fix from a failing-test log
const MERGE_BUG = `// deepMerge(base, over) -> a NEW object. Plain objects merge recursively. Arrays and every other value in \`over\` REPLACE
// the base value (arrays are not merged index by index). \`undefined\` in over is ignored (the base value stays);
// \`null\` replaces. The result shares no mutable structure (objects/arrays) with either input; inputs are never mutated.
export function deepMerge(base, over) {
  const out = base;
  for (const k of Object.keys(over)) {
    const v = over[k];
    if (typeof v === 'object' && v !== null && typeof out[k] === 'object') out[k] = deepMerge(out[k], v);
    else out[k] = v;
  }
  return out;
}`;
const CONFIG_SRC = `import { deepMerge } from './merge.mjs';

export const DEFAULTS = { port: 8080, hosts: ['a.local'], log: { level: 'info', file: null }, retry: { max: 3, delays: [100, 200] } };

export function loadConfig(overrides = {}) {
  return deepMerge(DEFAULTS, overrides);
}`;
const MERGE_LOG = `FAIL config.test.mjs
  ok   loads defaults
  FAIL loadConfig does not change DEFAULTS
       expected DEFAULTS.port 8080, got 9000
  FAIL arrays in overrides replace the default array
       loadConfig({ retry: { delays: [5] } }).retry.delays
       expected [ 5 ], got [ 5, 200 ]
  FAIL undefined in overrides keeps the default
       loadConfig({ port: undefined }).port  expected 8080, got undefined
  FAIL null replaces an object
       loadConfig({ log: null })
       TypeError: Cannot convert undefined or null to object
           at Function.keys (<anonymous>)
           at deepMerge (merge.mjs:6:23)
  ok   nested objects merge
7 tests, 4 failed`;
const MERGE_REF = `const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = v => Array.isArray(v) ? v.map(clone) : isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v;
export function deepMerge(base, over) {
  const out = clone(base);
  for (const k of Object.keys(over)) {
    const v = over[k];
    if (v === undefined) continue;
    out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : clone(v);
  }
  return out;
}`;
const MERGE_T = harness(`import { deepMerge } from './merge.mjs';\nimport { loadConfig, DEFAULTS } from './config.mjs';`, `
const deepFreeze = o => { if (o && typeof o === 'object') { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
t(() => assert.deepEqual(loadConfig(), { port: 8080, hosts: ['a.local'], log: { level: 'info', file: null }, retry: { max: 3, delays: [100, 200] } }));
t(() => { loadConfig({ port: 9000, log: { level: 'debug' } }); assert.equal(DEFAULTS.port, 8080); assert.equal(DEFAULTS.log.level, 'info'); });
t(() => { const r = loadConfig({ log: { level: 'debug' } }); assert.equal(r.log.level, 'debug'); assert.equal(r.log.file, null); });
t(() => assert.deepEqual(loadConfig({ hosts: ['x', 'y'] }).hosts, ['x', 'y']));
t(() => assert.deepEqual(loadConfig({ retry: { delays: [5] } }).retry, { max: 3, delays: [5] }));
t(() => assert.equal(loadConfig({ port: undefined }).port, 8080));
t(() => assert.equal(loadConfig({ log: null }).log, null));
t(() => assert.equal(deepMerge({ a: { b: 1 } }, { a: null }).a, null));
t(() => assert.deepEqual(deepMerge({ a: null }, { a: { b: 1 } }), { a: { b: 1 } }));
t(() => assert.deepEqual(deepMerge({ a: 1 }, { a: { b: 2 } }), { a: { b: 2 } }));
t(() => assert.deepEqual(deepMerge({ a: { b: 1 } }, { a: [1] }).a, [1]));
t(() => assert.notEqual(loadConfig().log, DEFAULTS.log));
t(() => assert.notEqual(loadConfig().hosts, DEFAULTS.hosts));
t(() => { const o = { x: { y: 1 }, z: [1] }; const r = deepMerge({}, o); assert.notEqual(r.x, o.x); assert.notEqual(r.z, o.z); });
t(() => { const base = deepFreeze({ a: { b: [1, 2] }, c: 1 }); const over = deepFreeze({ a: { b: [3] }, d: { e: 1 } }); assert.deepEqual(deepMerge(base, over), { a: { b: [3] }, c: 1, d: { e: 1 } }); });
t(() => assert.deepEqual(deepMerge({}, {}), {}));`);

// ================================================================ prac-migrate: callbacks -> promises across three files
const STORE_CB = `const data = new Map();
export function get(key, cb) { setImmediate(() => cb(null, data.has(key) ? data.get(key) : undefined)); }
export function put(key, value, cb) {
  setImmediate(() => { if (value === undefined) return cb(new Error('undefined value')); data.set(key, value); cb(null); });
}
export function keys(cb) { setImmediate(() => cb(null, [...data.keys()].sort())); }
export function _reset() { data.clear(); }`;
const ACCT_CB = `import { get, put } from './store.mjs';

export function deposit(id, amount, cb) {
  if (!(amount > 0)) return cb(new Error('bad amount'));
  get('acct:' + id, (err, bal) => {
    if (err) return cb(err);
    put('acct:' + id, (bal || 0) + amount, err2 => err2 ? cb(err2) : cb(null, (bal || 0) + amount));
  });
}

export function transfer(from, to, amount, cb) {
  get('acct:' + from, (err, bal) => {
    if (err) return cb(err);
    if ((bal || 0) < amount) return cb(new Error('insufficient funds'));
    put('acct:' + from, bal - amount, err2 => {
      if (err2) return cb(err2);
      deposit(to, amount, err3 => err3 ? cb(err3) : cb(null));
    });
  });
}`;
const REPORT_CB = `import { keys, get } from './store.mjs';

export function balances(cb) {
  keys((err, ks) => {
    if (err) return cb(err);
    const accts = ks.filter(k => k.startsWith('acct:'));
    const out = {};
    let left = accts.length;
    if (!left) return cb(null, out);
    let failed = false;
    accts.forEach(k => get(k, (e, v) => {
      if (failed) return;
      if (e) { failed = true; return cb(e); }
      out[k.slice(5)] = v;
      if (--left === 0) cb(null, out);
    }));
  });
}`;
const MIG_REF = [
  named('store.mjs', `const data = new Map();
export const get = key => new Promise(res => setImmediate(() => res(data.has(key) ? data.get(key) : undefined)));
export const put = (key, value) => new Promise((res, rej) => setImmediate(() => { if (value === undefined) return rej(new Error('undefined value')); data.set(key, value); res(); }));
export const keys = () => new Promise(res => setImmediate(() => res([...data.keys()].sort())));
export function _reset() { data.clear(); }`),
  named('accounts.mjs', `import { get, put } from './store.mjs';

export async function deposit(id, amount) {
  if (!(amount > 0)) throw new Error('bad amount');
  const bal = (await get('acct:' + id)) || 0;
  await put('acct:' + id, bal + amount);
  return bal + amount;
}

export async function transfer(from, to, amount) {
  const bal = (await get('acct:' + from)) || 0;
  if (bal < amount) throw new Error('insufficient funds');
  await put('acct:' + from, bal - amount);
  await deposit(to, amount);
}`),
  named('report.mjs', `import { keys, get } from './store.mjs';

export async function balances() {
  const accts = (await keys()).filter(k => k.startsWith('acct:'));
  const vals = await Promise.all(accts.map(k => get(k)));
  return Object.fromEntries(accts.map((k, i) => [k.slice(5), vals[i]]));
}`),
].join('\n\n');
const MIG_T = harness(`import fs from 'node:fs';\nimport { get, put, keys, _reset } from './store.mjs';\nimport { deposit, transfer } from './accounts.mjs';\nimport { balances } from './report.mjs';`, `
const rej = async (p, msg) => { let e; try { await p; } catch (x) { e = x; } assert.ok(e instanceof Error); if (msg) assert.equal(e.message, msg); };
_reset();
await ta(async () => { const p = put('a', 1); assert.ok(p instanceof Promise); assert.equal(await p, undefined); assert.equal(await get('a'), 1); });
await ta(async () => assert.equal(await get('missing'), undefined));
await ta(async () => rej(put('x', undefined), 'undefined value'));
await ta(async () => { await put('b', 2); assert.deepEqual(await keys(), ['a', 'b']); });
_reset();
await ta(async () => assert.equal(await deposit('x', 50), 50));
await ta(async () => assert.equal(await deposit('x', 25), 75));
await ta(async () => rej(deposit('x', -1), 'bad amount'));
await ta(async () => rej(deposit('x', 0), 'bad amount'));
await ta(async () => rej(deposit('x', NaN), 'bad amount'));
await ta(async () => { assert.equal(await transfer('x', 'y', 30), undefined); assert.equal(await get('acct:x'), 45); assert.equal(await get('acct:y'), 30); });
await ta(async () => { await rej(transfer('x', 'y', 1000), 'insufficient funds'); assert.equal(await get('acct:x'), 45); assert.equal(await get('acct:y'), 30); });
await ta(async () => rej(transfer('nobody', 'y', 1), 'insufficient funds'));
await ta(async () => assert.deepEqual(await balances(), { x: 45, y: 30 }));
await ta(async () => { _reset(); assert.deepEqual(await balances(), {}); });
await ta(async () => { await put('other', 5); await deposit('z', 1); assert.deepEqual(await balances(), { z: 1 }); });
t(() => { for (const f of ['accounts.mjs', 'report.mjs']) { const src = fs.readFileSync('./' + f, 'utf8'); assert.ok(!/\\bcb\\b|callback/i.test(src), f + ' still uses callbacks'); } });
t(() => assert.ok(/Promise\\.all|allSettled/.test(fs.readFileSync('./report.mjs', 'utf8')), 'balances should read in parallel'));`);

// ================================================================ prac-review: review a realistic diff with planted flaws
const REV_DIFF = `--- a/queue.js
+++ b/queue.js
@@ -1,18 +1,36 @@
 import { saveJob } from './db.js';

-const handlers = {};
+const handlers = Object.create(null);
 const cache = new Map();
+let running = 0;

 export function on(type, fn) { handlers[type] = fn; }

-export async function process(job) {
-  const fn = handlers[job.type];
-  if (!fn) throw new Error('no handler: ' + job.type);
-  return fn(job);
-}
+// Runs every job (at most \`concurrency\` at a time) and resolves with all results once ALL jobs finished.
+export async function processAll(jobs, concurrency = 4) {
+  const results = [];
+  jobs.forEach(async (job) => {
+    while (running >= concurrency) await new Promise(r => setTimeout(r, 10));
+    running++;
+    try {
+      const fn = handlers[job.type];
+      results.push(await fn(job));
+    } finally { running--; }
+  });
+  return results;
+}
+
+// Persist a job once; repeated calls for the same job return the same promise.
+export function cached(job) {
+  const key = job.type + job.id;
+  if (!cache.has(key)) cache.set(key, saveJob(job));
+  return cache.get(key);
+}`;
const REV_FLAWS = [
  ['forEach(async) is not awaited', /foreach|not awaited|never awaited|returns (before|early|immediately|an empty)|empty (array|results)|promise\.all|doesn.t wait|does not wait/i],
  ['missing handler check removed', /(missing|removed|dropped|lost|no|without)[^.\n]{0,50}(handler|check|guard)|handler[^.\n]{0,50}(undefined|missing|not found|not registered|throw)|TypeError|not a function/i],
  ['cache key collision', /collision|collide|ambiguous|separator|delimiter|concatenat|"a1"|ids? (12|1.?2)/i],
  ['rejected promise cached forever', /reject|fail(s|ed|ure)?[^.\n]{0,40}cach|cach[^.\n]{0,60}(fail|reject|error|forever|permanent|poison)/i],
];
const REV_REF = `DEFECTS: 4
1. processAll: jobs.forEach(async ...) does not wait for the callbacks, so the function returns the (still empty) results array before any job ran; use Promise.all with a real limiter, results must also keep input order.
2. The "no handler" check was removed: for an unknown job.type, fn is undefined and fn(job) throws a TypeError (not a function) inside the callback, which becomes an unhandled rejection and the job is silently lost.
3. cached(): key = job.type + job.id collides ("a1"+"2" vs "a"+"12"); use a separator or a composite key.
4. cached() stores the saveJob promise; if it rejects, the rejected promise stays in the cache forever and every later call fails; delete the entry on rejection.`;
const gradeReview = async text => {
  const t = String(text); if (!/DEFECTS:\s*\d+/i.test(t)) return { pass: false, score: 0, note: 'no "DEFECTS: <n>" first line' };
  const found = REV_FLAWS.filter(([, re]) => re.test(t)); const score = +(found.length / REV_FLAWS.length).toFixed(2);
  return { pass: found.length >= 3, score, note: `flaws found ${found.length}/${REV_FLAWS.length} (keyword match): ${found.map(f => f[0]).join('; ')}` };
};

// ================================================================ prac-logstats: parse + aggregate with edge cases
const LOG_REF = `const LEVELS = new Set(['DEBUG', 'INFO', 'WARN', 'ERROR']);
export function parseLine(line) {
  const m = /^(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(.*?)\\s*$/.exec(String(line).trim());
  if (!m) return null;
  const [, ts, level, service, rest] = m;
  if (!LEVELS.has(level) || Number.isNaN(Date.parse(ts))) return null;
  const d = /\\s*\\bdur=(\\d+)ms$/.exec(rest);
  return { ts, level, service, msg: d ? rest.slice(0, d.index).trim() : rest, ms: d ? Number(d[1]) : null };
}
export function summarize(lines) {
  const by = new Map();
  for (const l of lines) {
    const p = parseLine(l); if (!p) continue;
    const s = by.get(p.service) || { service: p.service, count: 0, errors: 0, durs: [] };
    s.count++; if (p.level === 'ERROR') s.errors++; if (p.ms !== null) s.durs.push(p.ms);
    by.set(p.service, s);
  }
  return [...by.values()].sort((a, b) => (a.service < b.service ? -1 : a.service > b.service ? 1 : 0)).map(s => {
    const d = s.durs.sort((a, b) => a - b);
    return { service: s.service, count: s.count, errors: s.errors, errorRate: +(s.errors / s.count).toFixed(3), p95: d.length ? d[Math.ceil(0.95 * d.length) - 1] : null };
  });
}`;
const LOG_T = harness(`import { parseLine, summarize } from './logstats.mjs';`, `
const L1 = '2026-03-01T10:00:00Z ERROR api GET /users failed dur=250ms';
t(() => assert.deepEqual(parseLine(L1), { ts: '2026-03-01T10:00:00Z', level: 'ERROR', service: 'api', msg: 'GET /users failed', ms: 250 }));
t(() => assert.deepEqual(parseLine('2026-03-01T10:00:01Z INFO db connected'), { ts: '2026-03-01T10:00:01Z', level: 'INFO', service: 'db', msg: 'connected', ms: null }));
t(() => assert.deepEqual(parseLine('  2026-03-01T10:00:01Z   WARN   db   slow query   dur=90ms  '), { ts: '2026-03-01T10:00:01Z', level: 'WARN', service: 'db', msg: 'slow query', ms: 90 }));
t(() => assert.equal(parseLine('2026-03-01T10:00:01Z INFO api retry dur=5ms later').ms, null));
t(() => assert.equal(parseLine('2026-03-01T10:00:01Z error api lower-case level'), null));
t(() => assert.equal(parseLine('not-a-date INFO api hello'), null));
t(() => assert.equal(parseLine('2026-03-01T10:00:01Z INFO'), null));
t(() => assert.equal(parseLine(''), null));
t(() => assert.equal(parseLine('2026-03-01T10:00:01Z TRACE api x'), null));
t(() => assert.deepEqual(summarize([]), []));
t(() => assert.deepEqual(summarize(['junk', L1, '2026-03-01T10:00:02Z INFO api ok dur=10ms', '2026-03-01T10:00:03Z INFO api ok']), [{ service: 'api', count: 3, errors: 1, errorRate: 0.333, p95: 250 }]));
t(() => { const ls = Array.from({ length: 20 }, (_, i) => '2026-03-01T10:00:00Z INFO s work dur=' + (i + 1) + 'ms'); assert.equal(summarize(ls)[0].p95, 19); });
t(() => assert.equal(summarize(['2026-03-01T10:00:00Z INFO s work dur=5ms'])[0].p95, 5));
t(() => assert.equal(summarize(['2026-03-01T10:00:00Z INFO s work'])[0].p95, null));
t(() => assert.deepEqual(summarize(['2026-03-01T10:00:00Z INFO db a', '2026-03-01T10:00:00Z INFO api a', '2026-03-01T10:00:00Z INFO Zeta a']).map(r => r.service), ['Zeta', 'api', 'db']));
t(() => { const r = summarize(['2026-03-01T10:00:00Z ERROR s a', '2026-03-01T10:00:00Z ERROR s b'])[0]; assert.equal(r.errorRate, 1); assert.equal(r.errors, 2); });
t(() => assert.equal(summarize(['2026-03-01T10:00:00Z INFO s a', '2026-03-01T10:00:00Z INFO s a', '2026-03-01T10:00:00Z ERROR s a'])[0].errorRate, 0.333));`);

// ================================================================ prac-retry: implementation AND its own tests
const RETRY_REF_SRC = `const defaultSleep = ms => new Promise(r => setTimeout(r, ms));
export async function retry(fn, { retries = 3, baseMs = 100, factor = 2, maxMs = 10000, sleep = defaultSleep, shouldRetry = () => true, onRetry } = {}) {
  if (!Number.isInteger(retries) || retries < 0) throw new RangeError('retries must be a non-negative integer');
  for (let attempt = 0; ; attempt++) {
    try { return await fn(attempt); }
    catch (err) {
      if (attempt >= retries || !shouldRetry(err)) throw err;
      const delay = Math.min(maxMs, baseMs * factor ** attempt);
      if (onRetry) onRetry(err, attempt + 1, delay);
      await sleep(delay);
    }
  }
}`;
const RETRY_TEST_REF = `import assert from 'node:assert/strict';
import { retry } from './retry.mjs';
const rec = () => { const d = []; return { d, sleep: async ms => { d.push(ms); } }; };
{ const r = rec(); let calls = 0; const v = await retry(async () => { calls++; return 'ok'; }, { sleep: r.sleep }); assert.equal(v, 'ok'); assert.equal(calls, 1); assert.deepEqual(r.d, []); }
{ const r = rec(); let n = 0; const v = await retry(async a => { n++; if (a < 2) throw new Error('e' + a); return a; }, { sleep: r.sleep }); assert.equal(v, 2); assert.equal(n, 3); assert.deepEqual(r.d, [100, 200]); }
{ const r = rec(); let n = 0; await assert.rejects(retry(async () => { throw new Error('e' + n++); }, { retries: 3, sleep: r.sleep }), /e3/); assert.equal(n, 4); assert.deepEqual(r.d, [100, 200, 400]); }
{ const r = rec(); await assert.rejects(retry(async () => { throw new Error('x'); }, { retries: 4, baseMs: 1000, maxMs: 3000, sleep: r.sleep })); assert.deepEqual(r.d, [1000, 2000, 3000, 3000]); }
{ const r = rec(); let n = 0; await assert.rejects(retry(async () => { n++; throw new Error('fatal'); }, { shouldRetry: e => e.message !== 'fatal', sleep: r.sleep }), /fatal/); assert.equal(n, 1); assert.deepEqual(r.d, []); }
{ const seq = []; let n = 0; await retry(async () => { if (n++ === 0) throw new Error('boom'); }, { sleep: async ms => seq.push('sleep' + ms), onRetry: (e, k, d) => seq.push('retry' + k + ':' + e.message + ':' + d) }); assert.deepEqual(seq, ['retry1:boom:100', 'sleep100']); }
{ const seen = []; await assert.rejects(retry(async a => { seen.push(a); throw new Error('x'); }, { retries: 2, sleep: async () => {} })); assert.deepEqual(seen, [0, 1, 2]); }
{ let n = 0; await assert.rejects(retry(async () => { n++; throw new Error('x'); }, { retries: 0, sleep: async () => {} })); assert.equal(n, 1); }
await assert.rejects(retry(async () => 1, { retries: -1 }), RangeError);
await assert.rejects(retry(async () => 1, { retries: 1.5 }), RangeError);
{ const r = rec(); await assert.rejects(retry(async () => { throw new Error('x'); }, { retries: 2, factor: 1, sleep: r.sleep })); assert.deepEqual(r.d, [100, 100]); }
{ const r = rec(); try { await retry(async () => { throw 'plain'; }, { retries: 1, sleep: r.sleep }); } catch (e) { assert.equal(e, 'plain'); } }`;
const RETRY_MUT = [
  RETRY_REF_SRC.replace('Math.min(maxMs, baseMs * factor ** attempt)', 'baseMs * factor ** attempt'),
  RETRY_REF_SRC.replace('attempt >= retries', 'attempt > retries'),
  RETRY_REF_SRC.replace(' || !shouldRetry(err)', ''),
  RETRY_REF_SRC.replace('baseMs * factor ** attempt', 'baseMs * (attempt + 1)'),
];
const RETRY_T = harness(`import { retry } from './retry.mjs';`, `
const rec = () => { const d = []; return { d, sleep: async ms => { d.push(ms); } }; };
const fails = async (p, check) => { let e; try { await p; } catch (x) { e = x; } assert.ok(e !== undefined, 'should reject'); if (check) check(e); };
await ta(async () => { const r = rec(); let c = 0; assert.equal(await retry(async () => { c++; return 'v'; }, { sleep: r.sleep }), 'v'); assert.equal(c, 1); assert.deepEqual(r.d, []); });
await ta(async () => { const r = rec(); let c = 0; assert.equal(await retry(async a => { c++; if (a < 2) throw new Error('x'); return a; }, { sleep: r.sleep }), 2); assert.equal(c, 3); assert.deepEqual(r.d, [100, 200]); });
await ta(async () => { const r = rec(); let c = 0; await fails(retry(async () => { throw new Error('e' + c++); }, { retries: 3, sleep: r.sleep }), e => assert.equal(e.message, 'e3')); assert.equal(c, 4); assert.deepEqual(r.d, [100, 200, 400]); });
await ta(async () => { const r = rec(); await fails(retry(async () => { throw new Error('x'); }, { retries: 4, baseMs: 1000, maxMs: 3000, sleep: r.sleep })); assert.deepEqual(r.d, [1000, 2000, 3000, 3000]); });
await ta(async () => { const r = rec(); let c = 0; await fails(retry(async () => { c++; throw new Error('no'); }, { shouldRetry: () => false, sleep: r.sleep })); assert.equal(c, 1); assert.deepEqual(r.d, []); });
await ta(async () => { const seq = []; let c = 0; await retry(async () => { if (c++ === 0) throw new Error('b'); }, { sleep: async ms => seq.push('s' + ms), onRetry: (e, k, d) => seq.push('r' + k + e.message + d) }); assert.deepEqual(seq, ['r1b100', 's100']); });
await ta(async () => { const seen = []; await fails(retry(async a => { seen.push(a); throw new Error('x'); }, { retries: 2, sleep: async () => {} })); assert.deepEqual(seen, [0, 1, 2]); });
await ta(async () => { let c = 0; await fails(retry(async () => { c++; throw new Error('x'); }, { retries: 0, sleep: async () => {} })); assert.equal(c, 1); });
await ta(async () => fails(retry(async () => 1, { retries: -1 }), e => assert.ok(e instanceof RangeError)));
await ta(async () => fails(retry(async () => 1, { retries: 2.5 }), e => assert.ok(e instanceof RangeError)));
await ta(async () => { const r = rec(); await fails(retry(async () => { throw new Error('x'); }, { retries: 2, factor: 1, baseMs: 50, sleep: r.sleep })); assert.deepEqual(r.d, [50, 50]); });
await ta(async () => { const r = rec(); await fails(retry(async () => { throw 'plain'; }, { retries: 1, sleep: r.sleep }), e => assert.equal(e, 'plain')); });
await ta(async () => { const r = rec(); let c = 0; assert.equal(await retry(() => { c++; if (c < 2) throw new Error('sync'); return 'done'; }, { sleep: r.sleep }), 'done'); });
await ta(async () => { const t0 = Date.now(); await retry(async a => { if (a < 1) throw new Error('x'); }, { baseMs: 20 }); assert.ok(Date.now() - t0 >= 15, 'default sleep must really wait'); });`);
const gradeRetry = async text => {
  const files = filesOf(text); const miss = ['retry.mjs', 'retry.test.mjs'].filter(n => !files[n]);
  if (miss.length) return { pass: false, score: 0, note: 'missing file block(s): ' + miss.join(', ') };
  const hid = scoreOf(L.runNode({ 'retry.mjs': files['retry.mjs'], 'test.mjs': RETRY_T }, 'test.mjs', 20000), 0);
  const self = L.runNode({ 'retry.mjs': files['retry.mjs'], 'retry.test.mjs': files['retry.test.mjs'] }, 'retry.test.mjs', 20000).code === 0;
  let killed = 0, refOk = false;
  if (L.runNode({ 'retry.mjs': RETRY_REF_SRC, 'retry.test.mjs': files['retry.test.mjs'] }, 'retry.test.mjs', 20000).code === 0) { refOk = true; for (const m of RETRY_MUT) if (L.runNode({ 'retry.mjs': m, 'retry.test.mjs': files['retry.test.mjs'] }, 'retry.test.mjs', 20000).code !== 0) killed++; }
  const score = +(0.6 * (hid.score || 0) + 0.15 * (self ? 1 : 0) + 0.25 * (refOk ? killed / RETRY_MUT.length : 0)).toFixed(2);
  return { pass: score >= 0.7, score, note: `impl ${hid.note}; own tests ${self ? 'pass' : 'FAIL'} on own impl; ${refOk ? 'catch ' + killed + '/' + RETRY_MUT.length + ' mutants' : 'own tests reject the correct impl'}` };
};

// ================================================================ prac-adapter: messy API payload -> clean order
const ORDER_REF = `const STATUSES = new Set(['paid', 'pending', 'refunded']);
const cents = x => { const n = Number(x); return Number.isFinite(n) ? Math.round(n * 100) : null; };
export function toOrder(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || raw.id === undefined || raw.id === null) throw new TypeError('invalid order');
  const m = /^(\\d{4}-\\d{2}-\\d{2})[ T](\\d{2}:\\d{2}:\\d{2})$/.exec(String(raw.created || '').trim());
  const iso = m ? m[1] + 'T' + m[2] + 'Z' : null;
  const createdAt = iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toISOString() : null;
  const c = raw.customer && typeof raw.customer === 'object' ? raw.customer : {};
  const name = typeof c.name === 'string' ? c.name.trim().replace(/\\s+/g, ' ') : '';
  const email = typeof c.email === 'string' && c.email.trim() ? c.email.trim().toLowerCase() : null;
  const lines = []; let dropped = 0;
  for (const it of Array.isArray(raw.items) ? raw.items : []) {
    const price = it && it.unit_price;
    const qty = Number(it && it.qty), unit = price === null || price === undefined || price === '' ? null : cents(price);
    if (!it || !Number.isInteger(qty) || qty <= 0 || unit === null || unit < 0) { dropped++; continue; }
    lines.push({ sku: String(it.sku), qty, unitCents: unit });
  }
  const ship = raw.shipping === null || raw.shipping === undefined || raw.shipping === '' ? 0 : (cents(raw.shipping) ?? 0);
  const status = String(raw.status || '').toLowerCase();
  return { id: String(raw.id), createdAt, customer: { name, email }, lines, dropped, shippingCents: ship, totalCents: lines.reduce((a, l) => a + l.qty * l.unitCents, 0) + ship, status: STATUSES.has(status) ? status : 'unknown' };
}`;
const ORDER_SAMPLE = `{
  "id": 1042,
  "created": "2026-03-01 14:05:00",
  "customer": { "name": "  Ada   Lovelace ", "email": "ADA@Example.com " },
  "items": [
    { "sku": "A-1", "qty": "2", "unit_price": "19.99" },
    { "sku": "B-2", "qty": 1, "unit_price": 5 },
    { "sku": "C-3", "qty": 0, "unit_price": 3 },
    { "sku": "D-4", "qty": 1, "unit_price": null }
  ],
  "shipping": 4.5,
  "status": "PAID"
}`;
const ORDER_T = harness(`import { toOrder } from './order.mjs';`, `
const SAMPLE = { id: 1042, created: '2026-03-01 14:05:00', customer: { name: '  Ada   Lovelace ', email: 'ADA@Example.com ' }, items: [{ sku: 'A-1', qty: '2', unit_price: '19.99' }, { sku: 'B-2', qty: 1, unit_price: 5 }, { sku: 'C-3', qty: 0, unit_price: 3 }, { sku: 'D-4', qty: 1, unit_price: null }], shipping: 4.5, status: 'PAID' };
t(() => assert.deepEqual(toOrder(SAMPLE), { id: '1042', createdAt: '2026-03-01T14:05:00.000Z', customer: { name: 'Ada Lovelace', email: 'ada@example.com' }, lines: [{ sku: 'A-1', qty: 2, unitCents: 1999 }, { sku: 'B-2', qty: 1, unitCents: 500 }], dropped: 2, shippingCents: 450, totalCents: 2 * 1999 + 500 + 450, status: 'paid' }));
t(() => assert.equal(toOrder({ id: 'x', created: '2026-03-01T14:05:00' }).createdAt, '2026-03-01T14:05:00.000Z'));
t(() => assert.equal(toOrder({ id: 'x', created: 'yesterday' }).createdAt, null));
t(() => assert.equal(toOrder({ id: 'x' }).createdAt, null));
t(() => assert.equal(toOrder({ id: 'x', created: '2026-13-45 99:99:99' }).createdAt, null));
t(() => assert.equal(toOrder({ id: 7 }).id, '7'));
t(() => assert.deepEqual(toOrder({ id: 1 }).customer, { name: '', email: null }));
t(() => assert.equal(toOrder({ id: 1, customer: { email: '   ' } }).customer.email, null));
t(() => assert.deepEqual(toOrder({ id: 1, items: [{ sku: 'a', qty: 1.5, unit_price: 1 }, { sku: 'b', qty: -1, unit_price: 1 }, { sku: 'c', qty: 'x', unit_price: 1 }, { sku: 'd', qty: 1, unit_price: 'abc' }, { sku: 'e', qty: 1, unit_price: -2 }] }).lines, []));
t(() => assert.equal(toOrder({ id: 1, items: [{ sku: 'a', qty: 1.5, unit_price: 1 }, { sku: 'b', qty: -1, unit_price: 1 }, { sku: 'c', qty: 'x', unit_price: 1 }, { sku: 'd', qty: 1, unit_price: 'abc' }, { sku: 'e', qty: 1, unit_price: -2 }] }).dropped, 5));
t(() => assert.deepEqual(toOrder({ id: 1, items: [{ sku: 'a', qty: 3, unit_price: '0.07' }] }).lines, [{ sku: 'a', qty: 3, unitCents: 7 }]));
t(() => { const o = toOrder({ id: 1, items: 'oops', shipping: '2' }); assert.deepEqual(o.lines, []); assert.equal(o.shippingCents, 200); assert.equal(o.totalCents, 200); assert.equal(o.dropped, 0); });
t(() => assert.equal(toOrder({ id: 1, shipping: null }).shippingCents, 0));
t(() => assert.equal(toOrder({ id: 1 }).shippingCents, 0));
t(() => assert.equal(toOrder({ id: 1, status: 'Refunded' }).status, 'refunded'));
t(() => assert.equal(toOrder({ id: 1, status: 'weird' }).status, 'unknown'));
t(() => assert.equal(toOrder({ id: 1 }).status, 'unknown'));
t(() => assert.throws(() => toOrder(null), TypeError));
t(() => assert.throws(() => toOrder({ created: '2026-03-01 00:00:00' }), TypeError));
t(() => assert.throws(() => toOrder([1]), TypeError));
t(() => assert.throws(() => toOrder('str'), TypeError));`);

// ================================================================ cases
const RELOAD = 'Reply with the file(s) requested, each in its own ```js block that starts with a first line `// FILE: <name>`, no other code blocks.';
export const practicalCases = [
  { id: 'prac-convention', job: 'practical', ref: fence(STATS_REF), grade: gradeScore('stats.mjs', STATS_T, 0.7, { 'registry.mjs': REG, 'sum.mjs': SUMC, 'upper.mjs': UPPERC }),
    prompt: `This small CLI keeps one file per command. Here is the registry and two existing commands:\n\n${named('registry.mjs', REG)}\n\n${named('sum.mjs', SUMC)}\n\n${named('upper.mjs', UPPERC)}\n\nAdd a new command in stats.mjs, following the conventions of the existing commands exactly (registration, usage handling, error handling, output through \`out\`, exit codes).\n\n\`stats [--median] <n> [<n>...]\` prints ONE line: \`count=<c> min=<m> max=<M> mean=<x.xx>\` (mean with 2 decimals; min and max printed as plain numbers). With \`--median\` as the FIRST argument the line gets \` median=<x.xx>\` appended (even count: average of the two middle values). No numbers (also with only --median) is a usage error; any non-number argument prints \`error: not a number\` and returns exit code 1.\n\n${JSB}` },
  { id: 'prac-tests', job: 'practical', ref: fence(INV_REF), grade: gradeInvTests,
    prompt: `Write tests for this module. The comment at the top is the specification; the tests will be run against the real implementation and against deliberately broken variants, and good tests must catch the broken ones (boundaries, error types, ordering, cleanup of empty entries).\n\n${named('inventory.mjs', INV)}\n\nWrite one plain script test file that imports from './inventory.mjs', uses only node:assert/strict (no test framework), runs top to bottom and exits non-zero on the first failed assertion. It must pass on the correct implementation. Reply with the complete test file in ONE \`\`\`js block, no other code blocks.` },
  { id: 'prac-bugfix-log', job: 'practical', ref: fence(MERGE_REF), grade: gradeScore('merge.mjs', MERGE_T, 0.7, { 'config.mjs': CONFIG_SRC }),
    prompt: `The tests for the config loader fail. Here is the failing output and the two source files. The comment above deepMerge is the spec. Fix the bug(s) at the root; do not change config.mjs or its exports.\n\n\`\`\`\n${MERGE_LOG}\n\`\`\`\n\n${named('config.mjs', CONFIG_SRC)}\n\n${named('merge.mjs', MERGE_BUG)}\n\nReply with the complete corrected merge.mjs in ONE \`\`\`js block (same export), no other code blocks.` },
  { id: 'prac-migrate', job: 'practical', ref: MIG_REF, grade: gradeFiles(['store.mjs', 'accounts.mjs', 'report.mjs'], MIG_T),
    prompt: `Migrate these three callback-style modules to Promises / async-await. Same function names and same behaviour (results, error messages, which operations run), but no callback parameters: functions return promises (errors become rejections, including validation errors - never a synchronous throw), and balances() should read all accounts in parallel. _reset stays synchronous. Keep the file names.\n\n${named('store.mjs', STORE_CB)}\n\n${named('accounts.mjs', ACCT_CB)}\n\n${named('report.mjs', REPORT_CB)}\n\nReply with all three complete files. ${RELOAD}` },
  { id: 'prac-review', job: 'practical', kind: 'text', ref: REV_REF, grade: gradeReview,
    prompt: `Review this diff of a job queue. The comments in the diff state the intended behaviour. Report real defects only (bugs, races, lost errors), not style. First line exactly \`DEFECTS: <count>\`, then one numbered line per defect saying what is wrong, when it breaks, and the fix in a few words.\n\n\`\`\`diff\n${REV_DIFF}\n\`\`\`` },
  { id: 'prac-logstats', job: 'practical', ref: fence(LOG_REF), grade: gradeScore('logstats.mjs', LOG_T),
    prompt: `Implement logstats.mjs exporting parseLine(line) and summarize(lines).\n\nLog line format: \`<ISO timestamp> <LEVEL> <service> <message words...> [dur=<int>ms]\`, fields separated by one or more spaces; leading/trailing whitespace is ignored. LEVEL is exactly one of DEBUG, INFO, WARN, ERROR (case-sensitive). A trailing \`dur=<digits>ms\` token is the duration and is not part of the message; \`dur=\` anywhere else is just message text.\n\nparseLine(line) -> { ts, level, service, msg, ms } (msg trimmed, ms a number or null when there is no trailing duration) or null for a malformed line (fewer than 4 fields, unknown level, a timestamp Date.parse cannot read).\n\nsummarize(lines) -> array of { service, count, errors, errorRate, p95 }, one per service, sorted by service name with plain string comparison (so 'Zeta' < 'api'); malformed lines are skipped; errors = number of ERROR lines; errorRate = errors / count rounded to 3 decimals; p95 = the nearest-rank 95th percentile (the ceil(0.95 * n)-th smallest) of the durations present for that service, null if it has none.\n\n${JSB}` },
  { id: 'prac-retry', job: 'practical', ref: named('retry.mjs', RETRY_REF_SRC) + '\n\n' + named('retry.test.mjs', RETRY_TEST_REF), grade: gradeRetry,
    prompt: `Write retry.mjs AND its test file retry.test.mjs.\n\nexport async function retry(fn, { retries = 3, baseMs = 100, factor = 2, maxMs = 10000, sleep, shouldRetry = () => true, onRetry } = {})\n- Calls fn(attempt) with attempt = 0, 1, 2 ... and resolves with its value (fn may be sync or async).\n- When fn throws/rejects: if attempt >= retries or shouldRetry(err) is falsy, reject with that same error (any thrown value, unchanged); otherwise wait delay = min(maxMs, baseMs * factor ** attempt) ms, so at most retries + 1 calls happen.\n- onRetry(err, nextAttempt, delay) (optional) is called right BEFORE the wait; nextAttempt starts at 1.\n- \`sleep(ms)\` is an injectable async wait (default: a real setTimeout wait) so tests never really wait.\n- retries must be a non-negative integer, otherwise the returned promise rejects with a RangeError.\n\nretry.test.mjs: a plain script importing from './retry.mjs', using only node:assert/strict and an injected fake sleep, top-level await allowed, exits non-zero on failure. It will be run against your implementation and against deliberately broken variants, so cover the delay sequence, the cap, the call count, shouldRetry, onRetry ordering and the RangeError.\n\n${RELOAD}` },
  { id: 'prac-adapter', job: 'practical', ref: fence(ORDER_REF), grade: gradeScore('order.mjs', ORDER_T),
    prompt: `A partner API returns messy order payloads. Sample:\n\n\`\`\`json\n${ORDER_SAMPLE}\n\`\`\`\n\nImplement order.mjs exporting toOrder(raw) that returns a clean order:\n{ id: String, createdAt: ISO-8601 UTC string or null, customer: { name, email }, lines: [{ sku: String, qty: Number, unitCents: Number }], dropped: Number, shippingCents: Number, totalCents: Number, status: 'paid'|'pending'|'refunded'|'unknown' }\n\nRules: \`created\` is UTC, 'YYYY-MM-DD HH:mm:ss' (a 'T' instead of the space is also accepted); anything unparseable or missing -> createdAt null. customer.name: trimmed with inner whitespace runs collapsed to one space ('' if missing); customer.email: trimmed + lower-cased, null if missing/blank. Items: qty may be a number or numeric string and must be a positive integer; price (unit_price, number or numeric string, in currency units) becomes integer cents with Math.round(price * 100) and must be a present, finite, non-negative number; an item that breaks a rule is dropped and counted in \`dropped\`. items missing or not an array -> no lines. shippingCents: same conversion, 0 when null/missing/invalid. totalCents = sum(qty * unitCents) + shippingCents. status is lower-cased, anything outside the three known values -> 'unknown'. Throw TypeError when raw is not a plain object or has no id.\n\n${JSB}` },
];
