// HARD battery: six different task types, each clearly harder than cases-long.mjs, graded by the FRACTION of checks that
// pass (pass = score >= 0.7). Only models that already look HIGH run it (bin/modelcap.mjs). Run: node eval/run.mjs run --suite hard
//   hard-multifile  3 files in the prompt, add a feature across them (changed signature, imports), answer = 3 files
//   hard-async      promise pool with races/ordering/failure bugs, graded with a deterministic deferred harness
//   hard-cron       ~70 line cron-expression parser from a spec (lists, ranges, steps, names, dom/dow rule)
//   hard-cache      LRU + TTL cache with an injected clock and eviction callbacks
//   hard-debug      failing test output + stack: the root cause is NOT in the function the tests name
//   hard-refactor   behaviour-preserving refactor under constraints, graded against the ORIGINAL code on a golden table
// No network; every grader finishes well inside the 20 s runNode limit. Prompts stay under ~2.5k tokens.
import * as L from './lib.mjs';

const harness = (imports, checks) => `${imports}\nlet ok = 0, n = 0;\nconst t = (fn) => { n++; try { fn(); ok++; } catch (e) {} };\nconst eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error('ne'); };\nconst thr = (fn) => { try { fn(); } catch (e) { return; } throw new Error('no throw'); };\n${checks}\nconsole.log('SCORE ' + ok + '/' + n);`;
const aharness = (imports, checks) => `${imports}\nlet ok = 0, n = 0;\nconst tick = () => new Promise(r => setImmediate(r));\nconst ta = async (fn) => { n++; try { await Promise.race([fn(), new Promise((_, rj) => setTimeout(() => rj(new Error('timeout')), 400))]); ok++; } catch (e) {} };\nconst eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error('ne'); };\nconst defer = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };\nprocess.on('unhandledRejection', () => {});\n${checks}\nconsole.log('SCORE ' + ok + '/' + n);\nprocess.exit(0);`;
const scoreOf = (r, need) => {
  const m = /SCORE (\d+)\/(\d+)/.exec(r.out); if (!m) return { pass: false, score: 0, note: 'did not run: ' + r.out.slice(0, 160) };
  const score = +m[1] / +m[2]; return { pass: score >= need, score: +score.toFixed(2), note: `score ${m[1]}/${m[2]}` };
};
const gradeScore = (file, test, need = 0.7, extra = {}) => async text => {
  const code = L.code(text); if (!code) return { pass: false, score: 0, note: 'no code block' };
  return scoreOf(L.runNode({ ...extra, [file]: code, 'test.mjs': test }, 'test.mjs', 20000), need);
};
// Multi-file answer: every ```js block starts with "// FILE: name.mjs"; all `names` must be present.
const gradeFiles = (names, test, need = 0.7) => async text => {
  const files = {};
  for (const b of L.blocks(text)) { const m = /^\s*\/\/\s*FILE:\s*([\w.-]+)\s*\n/.exec(b.body); if (m) files[m[1]] = b.body.slice(m[0].length); }
  const miss = names.filter(n => !files[n]); if (miss.length) return { pass: false, score: 0, note: 'missing file block(s): ' + miss.join(', ') };
  return scoreOf(L.runNode({ ...files, 'test.mjs': test }, 'test.mjs', 20000), need);
};
const fence = s => '```js\n' + s + '\n```';
const named = (n, s) => '```js\n// FILE: ' + n + '\n' + s + '\n```';
const JSB = 'Reply with the complete file in ONE ```js block (ES module, exactly the exports named), no other code blocks.';

// ---------------------------------------------------------------- hard-multifile
const MONEY0 = `export function fmt(cents) { return '$' + (cents / 100).toFixed(2); }`;
const CART0 = `import { fmt } from './money.mjs';
export function createCart() {
  const items = [];
  return {
    add(name, cents, qty = 1) { items.push({ name, cents, qty }); },
    total() { return items.reduce((s, i) => s + i.cents * i.qty, 0); },
    lines() { return items.map(i => i.name + ' x' + i.qty + ' ' + fmt(i.cents * i.qty)); },
  };
}`;
const REPORT0 = `import { fmt } from './money.mjs';
export function receipt(cart) { return [...cart.lines(), 'TOTAL ' + fmt(cart.total())].join('\\n'); }`;
const MONEY1 = `const SPEC = { USD: { sym: '$', dec: 2, th: ',', dp: '.', after: false }, EUR: { sym: '\\u20ac', dec: 2, th: '.', dp: ',', after: true }, JPY: { sym: '\\u00a5', dec: 0, th: ',', dp: '.', after: false } };
export function fmt(cents, currency = 'USD') {
  const s = SPEC[currency]; if (!s) throw new RangeError('unknown currency ' + currency);
  const neg = cents < 0, a = Math.abs(cents), div = 10 ** s.dec;
  const whole = String(Math.floor(a / div)).replace(/\\B(?=(\\d{3})+(?!\\d))/g, s.th);
  const frac = s.dec ? s.dp + String(a % div).padStart(s.dec, '0') : '';
  const body = whole + frac;
  return s.after ? (neg ? '-' : '') + body + ' ' + s.sym : (neg ? '-' : '') + s.sym + body;
}`;
const CART1 = `import { fmt } from './money.mjs';
export function createCart(currency = 'USD') {
  fmt(0, currency);
  const items = [];
  return {
    currency,
    add(name, cents, qty = 1) {
      if (!Number.isInteger(cents) || cents < 0) throw new RangeError('bad cents');
      if (!Number.isInteger(qty) || qty < 1) throw new RangeError('bad qty');
      const same = items.find(i => i.name === name && i.cents === cents);
      if (same) same.qty += qty; else items.push({ name, cents, qty });
    },
    total() { return items.reduce((s, i) => s + i.cents * i.qty, 0); },
    count() { return items.reduce((s, i) => s + i.qty, 0); },
    lines() { return items.map(i => i.name + ' x' + i.qty + ' ' + fmt(i.cents * i.qty, currency)); },
  };
}`;
const REPORT1 = `import { fmt } from './money.mjs';
export function receipt(cart, { header } = {}) {
  const out = header ? [String(header).toUpperCase()] : [];
  return [...out, ...cart.lines(), 'ITEMS ' + cart.count(), 'TOTAL ' + fmt(cart.total(), cart.currency)].join('\\n');
}`;
const MULTI_T = harness(`import { fmt } from './money.mjs';\nimport { createCart } from './cart.mjs';\nimport { receipt } from './report.mjs';`, `
t(() => eq(fmt(1250), '$12.50')); t(() => eq(fmt(123456789), '$1,234,567.89')); t(() => eq(fmt(5, 'USD'), '$0.05')); t(() => eq(fmt(-500), '-$5.00'));
t(() => eq(fmt(123450, 'EUR'), '1.234,50 \\u20ac')); t(() => eq(fmt(7, 'EUR'), '0,07 \\u20ac')); t(() => eq(fmt(-250, 'EUR'), '-2,50 \\u20ac'));
t(() => eq(fmt(1235, 'JPY'), '\\u00a51,235')); t(() => eq(fmt(0, 'JPY'), '\\u00a50')); t(() => thr(() => fmt(1, 'XYZ')));
t(() => { const c = createCart(); c.add('pen', 150, 2); c.add('ink', 999); eq(c.lines(), ['pen x2 $3.00', 'ink x1 $9.99']); eq(c.total(), 1299); eq(c.currency, 'USD'); });
t(() => { const c = createCart('EUR'); c.add('pen', 150, 2); eq(c.lines(), ['pen x2 3,00 \\u20ac']); eq(c.currency, 'EUR'); });
t(() => { const c = createCart(); c.add('pen', 150); c.add('pen', 150, 2); eq(c.lines(), ['pen x3 $4.50']); eq(c.count(), 3); });
t(() => { const c = createCart(); c.add('pen', 150); c.add('pen', 200); eq(c.lines().length, 2); });
t(() => thr(() => createCart().add('x', 1.5))); t(() => thr(() => createCart().add('x', -1))); t(() => thr(() => createCart().add('x', 100, 0))); t(() => thr(() => createCart().add('x', 100, 1.5)));
t(() => thr(() => createCart('XYZ')));
t(() => { const c = createCart(); c.add('pen', 150, 2); c.add('ink', 999); eq(receipt(c), 'pen x2 $3.00\\nink x1 $9.99\\nITEMS 3\\nTOTAL $12.99'); });
t(() => { const c = createCart('JPY'); c.add('tea', 480, 3); eq(receipt(c, { header: 'Shop 1' }), 'SHOP 1\\ntea x3 \\u00a51,440\\nITEMS 3\\nTOTAL \\u00a51,440'); });
t(() => { const c = createCart('EUR'); eq(receipt(c), 'ITEMS 0\\nTOTAL 0,00 \\u20ac'); });`);
const MULTI_REF = [named('money.mjs', MONEY1), named('cart.mjs', CART1), named('report.mjs', REPORT1)].join('\n\n');

// ---------------------------------------------------------------- hard-async
const POOL_BUG = `export async function mapLimit(items, limit, fn) {
  const results = [];
  let next = 0, active = 0;
  return new Promise((resolve, reject) => {
    const launch = () => {
      while (active < limit && next < items.length) {
        const i = next++;
        active++;
        fn(items[i], i).then(r => { results.push(r); active--; launch(); }, reject);
      }
      if (active === 0 && next >= items.length) resolve(results);
    };
    launch();
  });
}`;
const POOL_REF = `export function mapLimit(items, limit, fn) {
  items = [...items];
  return new Promise((resolve, reject) => {
    if (!Number.isInteger(limit) || limit < 1) return reject(new RangeError('limit must be a positive integer'));
    const results = new Array(items.length);
    let next = 0, active = 0, done = 0, failed = false;
    if (!items.length) return resolve(results);
    const fail = e => { if (!failed) { failed = true; reject(e); } };
    const pump = () => {
      while (!failed && active < limit && next < items.length) {
        const i = next++; active++;
        let p;
        try { p = Promise.resolve(fn(items[i], i)); } catch (e) { fail(e); return; }
        p.then(r => { if (failed) return; results[i] = r; active--; done++; if (done === items.length) resolve(results); else pump(); }, fail);
      }
    };
    pump();
  });
}`;
const POOL_T = aharness(`import { mapLimit } from './pool.mjs';`, `
const run = (limit, n, extra = {}) => { const ds = Array.from({ length: n }, defer), started = []; let act = 0, max = 0;
  const p = mapLimit(ds.map((_, i) => i), limit, (x, i) => { started.push([x, i]); act++; max = Math.max(max, act); return ds[x].promise.finally(() => { act--; }); });
  return { ds, started, p, maxActive: () => max }; };
await ta(async () => { const r = run(3, 3); await tick(); r.ds[2].resolve('c'); r.ds[0].resolve('a'); r.ds[1].resolve('b'); eq(await r.p, ['a', 'b', 'c']); });
await ta(async () => { const r = run(2, 5); await tick(); eq(r.started.length, 2); r.ds[1].resolve(1); await tick(); eq(r.started.length, 3); eq(r.started[2], [2, 2]); r.ds[0].resolve(0); await tick(); eq(r.started.length, 4); });
await ta(async () => { const r = run(2, 6); await tick(); for (const i of [1, 0, 3, 2, 5, 4]) { r.ds[i].resolve(i * 10); await tick(); } eq(await r.p, [0, 10, 20, 30, 40, 50]); eq(r.maxActive(), 2); });
await ta(async () => { eq(await mapLimit([], 3, () => 1), []); });
await ta(async () => { eq(await mapLimit([1, 2, 3], 10, x => x * 2), [2, 4, 6]); });
await ta(async () => { eq(await mapLimit([1, 2, 3], 2, async (x, i) => x + i), [1, 3, 5]); });
await ta(async () => { const r = run(1, 3); await tick(); r.ds[0].reject(new Error('boom')); let e; try { await r.p; } catch (x) { e = x; } eq(e && e.message, 'boom'); await tick(); eq(r.started.length, 1); });
await ta(async () => { const r = run(2, 5); await tick(); r.ds[1].reject(new Error('first')); await tick(); r.ds[0].resolve(0); await tick(); eq(r.started.length, 2); let e; try { await r.p; } catch (x) { e = x; } eq(e && e.message, 'first'); });
await ta(async () => { const r = run(2, 2); await tick(); r.ds[0].reject(new Error('one')); r.ds[1].reject(new Error('two')); let e; try { await r.p; } catch (x) { e = x; } eq(e.message, 'one'); });
await ta(async () => { const calls = []; let e; try { await mapLimit([1, 2, 3], 1, x => { calls.push(x); if (x === 2) throw new Error('sync'); return x; }); } catch (x) { e = x; } eq(e && e.message, 'sync'); await tick(); eq(calls, [1, 2]); });
await ta(async () => { let e; try { await mapLimit([1], 0, x => x); } catch (x) { e = x; } eq(e instanceof RangeError, true); });
await ta(async () => { let e; try { await mapLimit([1], 1.5, x => x); } catch (x) { e = x; } eq(e instanceof RangeError, true); });
await ta(async () => { let e; try { await mapLimit([1], -2, x => x); } catch (x) { e = x; } eq(e instanceof RangeError, true); });
await ta(async () => { const r = run(2, 3); await tick(); r.ds[0].resolve(undefined); r.ds[1].resolve(null); r.ds[2].resolve(0); eq(await r.p, [undefined, null, 0].map(v => v)); });`);

// ---------------------------------------------------------------- hard-cron
const CRON_REF = `const NAMES = { month: ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'], dow: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] };
const RANGE = { minute: [0, 59], hour: [0, 23], dom: [1, 31], month: [1, 12], dow: [0, 7] };
function field(raw, name) {
  const [lo, hi] = RANGE[name], top = name === 'dow' ? 6 : hi, out = new Set();
  const num = s => {
    let v; const up = s.toUpperCase();
    if (/^\\d+$/.test(s)) v = Number(s);
    else if (NAMES[name] && NAMES[name].includes(up)) v = NAMES[name].indexOf(up) + (name === 'month' ? 1 : 0);
    else throw new SyntaxError('bad value ' + s + ' in ' + name);
    if (v < lo || v > hi) throw new RangeError(name + ' out of range: ' + s);
    return v;
  };
  for (const item of raw.split(',')) {
    if (!item) throw new SyntaxError('empty item in ' + name);
    const parts = item.split('/'); if (parts.length > 2) throw new SyntaxError('bad step in ' + name);
    const [base, stepS] = parts; let step = 1;
    if (stepS !== undefined) { if (!/^\\d+$/.test(stepS) || Number(stepS) < 1) throw new SyntaxError('bad step in ' + name); step = Number(stepS); }
    let a, b;
    if (base === '*') { a = lo; b = top; }
    else if (base.includes('-')) { const r = base.split('-'); if (r.length !== 2) throw new SyntaxError('bad range'); a = num(r[0]); b = num(r[1]); if (a > b) throw new RangeError('reversed range in ' + name); }
    else { a = num(base); b = stepS !== undefined ? top : a; }
    for (let v = a; v <= b; v += step) out.add(name === 'dow' && v === 7 ? 0 : v);
  }
  return [...out].sort((x, y) => x - y);
}
export function parseCron(expr) {
  if (typeof expr !== 'string') throw new TypeError('expr must be a string');
  const f = expr.trim().split(/\\s+/); if (f.length !== 5) throw new SyntaxError('need 5 fields');
  const names = ['minute', 'hour', 'dom', 'month', 'dow'], out = {};
  names.forEach((n, i) => { out[n] = field(f[i], n); });
  return out;
}
export function matches(expr, date) {
  const p = parseCron(expr), f = expr.trim().split(/\\s+/);
  const domOk = p.dom.includes(date.getUTCDate()), dowOk = p.dow.includes(date.getUTCDay());
  const dayOk = f[2].startsWith('*') || f[4].startsWith('*') ? domOk && dowOk : domOk || dowOk;
  return p.minute.includes(date.getUTCMinutes()) && p.hour.includes(date.getUTCHours()) && p.month.includes(date.getUTCMonth() + 1) && dayOk;
}`;
const CRON_T = harness(`import { parseCron, matches } from './cron.mjs';`, `
const r = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
t(() => eq(parseCron('* * * * *'), { minute: r(0, 59), hour: r(0, 23), dom: r(1, 31), month: r(1, 12), dow: r(0, 6) }));
t(() => eq(parseCron('5 4 1 2 3').minute, [5])); t(() => eq(parseCron('0,30 * * * *').minute, [0, 30])); t(() => eq(parseCron('30,0,30 * * * *').minute, [0, 30]));
t(() => eq(parseCron('*/15 * * * *').minute, [0, 15, 30, 45])); t(() => eq(parseCron('10-20/5 * * * *').minute, [10, 15, 20])); t(() => eq(parseCron('50/5 * * * *').minute, [50, 55]));
t(() => eq(parseCron('* 9-17 * * *').hour, r(9, 17))); t(() => eq(parseCron('* */6 * * *').hour, [0, 6, 12, 18]));
t(() => eq(parseCron('* * 1,15 * *').dom, [1, 15])); t(() => eq(parseCron('* * */10 * *').dom, [1, 11, 21, 31]));
t(() => eq(parseCron('* * * jan,Mar-MAY *').month, [1, 3, 4, 5])); t(() => eq(parseCron('* * * */4 *').month, [1, 5, 9]));
t(() => eq(parseCron('* * * * MON-FRI').dow, [1, 2, 3, 4, 5])); t(() => eq(parseCron('* * * * 7').dow, [0])); t(() => eq(parseCron('* * * * 5-7').dow, [0, 5, 6])); t(() => eq(parseCron('* * * * 0,7').dow, [0])); t(() => eq(parseCron('* * * * */2').dow, [0, 2, 4, 6]));
t(() => eq(parseCron('  0   12  * * sun ').dow, [0]));
t(() => thr(() => parseCron('* * * *'))); t(() => thr(() => parseCron('* * * * * *'))); t(() => thr(() => parseCron('60 * * * *'))); t(() => thr(() => parseCron('* 24 * * *'))); t(() => thr(() => parseCron('* * 0 * *'))); t(() => thr(() => parseCron('* * * 13 *'))); t(() => thr(() => parseCron('* * * * 8')));
t(() => thr(() => parseCron('*/0 * * * *'))); t(() => thr(() => parseCron('5-1 * * * *'))); t(() => thr(() => parseCron('1,,2 * * * *'))); t(() => thr(() => parseCron('a * * * *'))); t(() => thr(() => parseCron('1-2-3 * * * *'))); t(() => thr(() => parseCron('1/2/3 * * * *'))); t(() => thr(() => parseCron('* * * MON *')));
const D = (s) => new Date(s + 'Z');
t(() => eq(matches('30 14 * * *', D('2024-03-10T14:30:00')), true)); t(() => eq(matches('30 14 * * *', D('2024-03-10T14:31:00')), false));
t(() => eq(matches('0 0 1 1 *', D('2025-01-01T00:00:00')), true)); t(() => eq(matches('0 0 * * MON', D('2024-03-11T00:00:00')), true)); t(() => eq(matches('0 0 * * MON', D('2024-03-12T00:00:00')), false));
t(() => eq(matches('0 0 15 * MON', D('2024-03-11T00:00:00')), true)); t(() => eq(matches('0 0 15 * MON', D('2024-03-15T00:00:00')), true)); t(() => eq(matches('0 0 15 * MON', D('2024-03-12T00:00:00')), false));
t(() => eq(matches('0 0 */2 * MON', D('2024-03-11T00:00:00')), true)); t(() => eq(matches('0 0 */2 * MON', D('2024-03-12T00:00:00')), false));
t(() => eq(matches('0 0 15 * *', D('2024-03-15T00:00:00')), true)); t(() => eq(matches('*/5 * * 2 *', D('2024-03-15T00:05:00')), false));`);

// ---------------------------------------------------------------- hard-cache
const CACHE_REF = `export function createCache({ max = Infinity, ttl = Infinity, now = Date.now, onEvict } = {}) {
  if (typeof max !== 'number' || !(max >= 1)) throw new RangeError('max must be >= 1');
  const m = new Map();
  const alive = e => e.exp > now();
  const drop = (k, reason) => { const e = m.get(k); m.delete(k); if (reason && onEvict) onEvict(k, e.value, reason); };
  const purge = () => { for (const [k, e] of [...m]) if (!alive(e)) drop(k, 'expire'); };
  const live = k => { const e = m.get(k); if (!e) return null; if (!alive(e)) { drop(k, 'expire'); return null; } return e; };
  return {
    get(k) { const e = live(k); if (!e) return undefined; m.delete(k); m.set(k, e); return e.value; },
    peek(k) { const e = live(k); return e ? e.value : undefined; },
    has(k) { return !!live(k); },
    set(k, v, opts = {}) {
      const t = opts.ttl ?? ttl;
      m.delete(k); m.set(k, { value: v, exp: now() + t });
      if (m.size > max) { purge(); while (m.size > max) drop(m.keys().next().value, 'evict'); }
      return this;
    },
    delete(k) { const e = live(k); if (!e) return false; drop(k); return true; },
    size() { purge(); return m.size; },
    keys() { purge(); return [...m.keys()].reverse(); },
    clear() { m.clear(); },
  };
}`;
const CACHE_T = harness(`import { createCache } from './cache.mjs';`, `
const mk = (o = {}) => { const c = { t: 0, ev: [] }; c.cache = createCache({ now: () => c.t, onEvict: (k, v, why) => c.ev.push([k, v, why]), ...o }); return c; };
t(() => { const c = mk({ max: 2 }); c.cache.set('a', 1).set('b', 2); eq(c.cache.get('a'), 1); eq(c.cache.get('zz'), undefined); eq(c.cache.size(), 2); });
t(() => { const c = mk({ max: 2 }); c.cache.set('a', 1); c.cache.set('b', 2); c.cache.set('c', 3); eq(c.cache.has('a'), false); eq(c.cache.keys(), ['c', 'b']); eq(c.ev, [['a', 1, 'evict']]); });
t(() => { const c = mk({ max: 2 }); c.cache.set('a', 1); c.cache.set('b', 2); c.cache.get('a'); c.cache.set('c', 3); eq(c.cache.keys(), ['c', 'a']); eq(c.ev, [['b', 2, 'evict']]); });
t(() => { const c = mk({ max: 2 }); c.cache.set('a', 1); c.cache.set('b', 2); c.cache.peek('a'); c.cache.has('a'); c.cache.set('c', 3); eq(c.cache.keys(), ['c', 'b']); });
t(() => { const c = mk({ max: 2 }); c.cache.set('a', 1); c.cache.set('b', 2); c.cache.set('a', 10); eq(c.cache.keys(), ['a', 'b']); eq(c.cache.get('a'), 10); eq(c.ev, []); c.cache.set('c', 3); eq(c.cache.keys(), ['c', 'a']); });
t(() => { const c = mk({ ttl: 100 }); c.cache.set('a', 1); c.t = 99; eq(c.cache.get('a'), 1); c.t = 100; eq(c.cache.get('a'), undefined); eq(c.ev, [['a', 1, 'expire']]); });
t(() => { const c = mk({ ttl: 100 }); c.cache.set('a', 1); c.t = 50; c.cache.get('a'); c.t = 100; eq(c.cache.has('a'), false); });
t(() => { const c = mk({ ttl: 100 }); c.cache.set('a', 1); c.t = 60; c.cache.set('a', 2); c.t = 120; eq(c.cache.get('a'), 2); c.t = 160; eq(c.cache.get('a'), undefined); });
t(() => { const c = mk({ ttl: 100 }); c.cache.set('a', 1, { ttl: 10 }); c.cache.set('b', 2); c.t = 10; eq(c.cache.has('a'), false); eq(c.cache.has('b'), true); });
t(() => { const c = mk({ ttl: 10 }); c.cache.set('a', 1, { ttl: Infinity }); c.t = 1e9; eq(c.cache.get('a'), 1); });
t(() => { const c = mk({ max: 2, ttl: 100 }); c.cache.set('a', 1, { ttl: 5 }); c.cache.set('b', 2); c.t = 10; c.cache.set('c', 3); eq(c.cache.keys(), ['c', 'b']); eq(c.ev, [['a', 1, 'expire']]); });
t(() => { const c = mk({ ttl: 10 }); c.cache.set('a', 1); c.cache.set('b', 2); c.t = 5; c.cache.set('c', 3); c.t = 12; eq(c.cache.size(), 1); eq(c.cache.keys(), ['c']); eq(c.ev.map(e => e[2]), ['expire', 'expire']); });
t(() => { const c = mk(); c.cache.set('a', 1); eq(c.cache.delete('a'), true); eq(c.cache.delete('a'), false); eq(c.ev, []); eq(c.cache.size(), 0); });
t(() => { const c = mk({ ttl: 5 }); c.cache.set('a', 1); c.t = 5; eq(c.cache.delete('a'), false); eq(c.ev, [['a', 1, 'expire']]); });
t(() => { const c = mk(); c.cache.set('u', undefined); eq(c.cache.has('u'), true); eq(c.cache.get('u'), undefined); eq(c.cache.size(), 1); });
t(() => { const c = mk({ ttl: 5 }); c.cache.set('z', 1, { ttl: 0 }); eq(c.cache.has('z'), false); });
t(() => thr(() => createCache({ max: 0 }))); t(() => thr(() => createCache({ max: -1 })));
t(() => { const c = mk({ max: 3 }); for (const k of 'abcde') c.cache.set(k, k); eq(c.cache.keys(), ['e', 'd', 'c']); eq(c.ev.map(e => e[0]), ['a', 'b']); });
t(() => { const c = mk({ max: 2 }); c.cache.set('a', 1); c.cache.clear(); eq(c.cache.size(), 0); eq(c.ev, []); });`);

// ---------------------------------------------------------------- hard-debug
const DUR_BUG = `const UNITS = { d: 86400, h: 3600, m: 60, s: 1 };

function breakdown(totalSec) {
  const out = {};
  let rest = totalSec;
  for (const u of ['d', 'h', 'm', 's']) { out[u] = Math.floor(rest / UNITS[u]); rest -= out[u] * UNITS[u]; }
  return out;
}

function toSeconds(ms) {
  return Math.round(ms / 1000);
}

// formatDuration(ms): '1d 2h 3m 4s'; zero parts are omitted; below one second -> '0s'. Sub-second remainders are dropped
// (truncated, never rounded up). Negative or non-finite input throws RangeError.
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError('bad duration');
  const b = breakdown(toSeconds(ms));
  const s = Object.entries(b).filter(([, v]) => v > 0).map(([u, v]) => v + u).join(' ');
  return s || '0s';
}

// parseDuration(str): inverse of formatDuration, in milliseconds. Tokens are number+unit (d h m s) separated by optional
// whitespace; the number may be decimal ('1.5h' = 5400000, '0.5s' = 500). '' -> 0. Anything else throws SyntaxError.
export function parseDuration(str) {
  let total = 0;
  const re = /(\\d+)\\s*([dhms])/g;
  let m;
  while ((m = re.exec(str))) total += Number(m[1]) * UNITS[m[2]];
  return total * 1000;
}`;
const DUR_REF = DUR_BUG.replace('return Math.round(ms / 1000);', 'return Math.floor(ms / 1000);').replace(/export function parseDuration[\s\S]*$/, `export function parseDuration(str) {
  const s = String(str).trim(); if (s === '') return 0;
  const re = /^(\\d+(?:\\.\\d+)?|\\.\\d+)\\s*([dhms])\\s*/;
  let rest = s, total = 0;
  while (rest) { const m = re.exec(rest); if (!m) throw new SyntaxError('bad duration: ' + str); total += Number(m[1]) * UNITS[m[2]]; rest = rest.slice(m[0].length); }
  return Math.round(total * 1000);
}`);
const DUR_OUT = `FAIL  duration.test.mjs
  formatDuration
    x keeps sub-second remainders out        (1.2ms)
        AssertionError: expected '1s' but got '2s'   for formatDuration(1999)
            at formatDuration (duration.mjs:20:11)
            at Context.<anonymous> (duration.test.mjs:6:14)
    x last second of a day                   (0.3ms)
        AssertionError: expected '23h 59m 59s' but got '1d'   for formatDuration(86399999)
            at formatDuration (duration.mjs:20:11)
            at Context.<anonymous> (duration.test.mjs:9:14)
  parseDuration
    x decimal hours                          (0.2ms)
        AssertionError: expected 5400000 but got 3600000   for parseDuration('1.5h')
            at parseDuration (duration.mjs:31:10)
    x rejects garbage                        (0.1ms)
        AssertionError: expected SyntaxError but nothing was thrown   for parseDuration('abc')
            at parseDuration (duration.mjs:31:10)
    ok formatDuration(90061000) === '1d 1h 1m 1s'
    ok parseDuration('1h 30m') === 5400000`;
const DUR_T = harness(`import { formatDuration as f, parseDuration as p } from './duration.mjs';`, `
t(() => eq(f(0), '0s')); t(() => eq(f(999), '0s')); t(() => eq(f(1000), '1s')); t(() => eq(f(1999), '1s')); t(() => eq(f(59999), '59s')); t(() => eq(f(60000), '1m')); t(() => eq(f(3600000), '1h'));
t(() => eq(f(86399999), '23h 59m 59s')); t(() => eq(f(90061000), '1d 1h 1m 1s')); t(() => eq(f(172800000), '2d')); t(() => eq(f(3661500), '1h 1m 1s'));
t(() => thr(() => f(-1))); t(() => thr(() => f(NaN))); t(() => thr(() => f(Infinity)));
t(() => eq(p('1h 30m'), 5400000)); t(() => eq(p('1.5h'), 5400000)); t(() => eq(p('0.5s'), 500)); t(() => eq(p('90s'), 90000)); t(() => eq(p('2d'), 172800000)); t(() => eq(p('1d2h3m4s'), 93784000)); t(() => eq(p(''), 0)); t(() => eq(p('.25m'), 15000));
t(() => thr(() => p('abc'))); t(() => thr(() => p('5'))); t(() => thr(() => p('1h garbage'))); t(() => thr(() => p('1.5.5h'))); t(() => thr(() => p('1x')));
t(() => eq(f(p('1h 30m')), '1h 30m')); t(() => eq(f(p('1d 2h 3m 4s')), '1d 2h 3m 4s'));`);

// ---------------------------------------------------------------- hard-refactor
const INV_ORIG = `export function priceOrder(order) {
  let sub = 0;
  for (const l of order.lines) {
    let p = l.price * l.qty;
    if (l.qty >= 10) p = p * 0.95;
    sub += Math.round(p * 100) / 100;
  }
  let disc = 0;
  if (order.customer === 'gold') disc = sub * 0.1;
  else if (order.customer === 'silver') disc = sub * 0.05;
  if (sub > 500) disc += 20;
  if (disc > sub) disc = sub;
  disc = Math.round(disc * 100) / 100;
  const rate = { CA: 0.0725, NY: 0.04, TX: 0.0625 }[order.region] ?? 0;
  let taxable = 0;
  for (const l of order.lines) {
    let p = l.price * l.qty;
    if (l.qty >= 10) p = p * 0.95;
    p = Math.round(p * 100) / 100;
    if (order.region === 'NY' && l.category === 'clothing' && l.price < 110) continue;
    taxable += p;
  }
  const share = sub === 0 ? 0 : taxable / sub;
  let tax = Math.round(taxable * rate * 100) / 100 - Math.round(disc * share * rate * 100) / 100;
  tax = Math.round(tax * 100) / 100;
  return { subtotal: sub, discount: disc, tax, total: Math.round((sub - disc + tax) * 100) / 100 };
}`;
const INV_REF = `export function linePrice(l) {
  let p = l.price * l.qty;
  if (l.qty >= 10) p = p * 0.95;
  return Math.round(p * 100) / 100;
}
export function subtotal(lines) {
  let s = 0;
  for (const l of lines) s += linePrice(l);
  return s;
}
export function discountFor(sub, customer) {
  let disc = 0;
  if (customer === 'gold') disc = sub * 0.1;
  else if (customer === 'silver') disc = sub * 0.05;
  if (sub > 500) disc += 20;
  if (disc > sub) disc = sub;
  return Math.round(disc * 100) / 100;
}
export function taxFor(order, sub, disc) {
  const rate = { CA: 0.0725, NY: 0.04, TX: 0.0625 }[order.region] ?? 0;
  let taxable = 0;
  for (const l of order.lines) {
    if (order.region === 'NY' && l.category === 'clothing' && l.price < 110) continue;
    taxable += linePrice(l);
  }
  const share = sub === 0 ? 0 : taxable / sub;
  const tax = Math.round(taxable * rate * 100) / 100 - Math.round(disc * share * rate * 100) / 100;
  return Math.round(tax * 100) / 100;
}
export function priceOrder(order) {
  const sub = subtotal(order.lines);
  const discount = discountFor(sub, order.customer);
  const tax = taxFor(order, sub, discount);
  return { subtotal: sub, discount, tax, total: Math.round((sub - discount + tax) * 100) / 100 };
}`;
const INV_T = `import fs from 'node:fs';
import * as inv from './invoice.mjs';
import { priceOrder as golden } from './orig.mjs';
let ok = 0, n = 0;
const t = (fn) => { n++; try { fn(); ok++; } catch (e) {} };
const eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error('ne'); };
const deepFreeze = o => { Object.values(o).forEach(v => typeof v === 'object' && v && deepFreeze(v)); return Object.freeze(o); };
const L = (price, qty, category = 'misc') => ({ price, qty, category });
const orders = [
  { lines: [], customer: 'none', region: 'CA' }, { lines: [L(19.99, 1)], customer: 'none', region: 'XX' }, { lines: [L(19.99, 3)], customer: 'gold', region: 'CA' },
  { lines: [L(2.5, 10), L(0.99, 12)], customer: 'silver', region: 'TX' }, { lines: [L(120, 5), L(30, 1, 'clothing')], customer: 'gold', region: 'NY' },
  { lines: [L(60, 2, 'clothing'), L(109.99, 1, 'clothing'), L(110, 1, 'clothing')], customer: 'none', region: 'NY' }, { lines: [L(1, 1)], customer: 'gold', region: 'TX' },
  { lines: [L(0.01, 1)], customer: 'silver', region: 'CA' }, { lines: [L(499.99, 1), L(0.02, 1)], customer: 'none', region: 'CA' }, { lines: [L(250.25, 2)], customer: 'silver', region: 'NY' },
  { lines: [L(33.33, 3), L(7.77, 15)], customer: 'gold', region: 'CA' }, { lines: [L(15, 20, 'clothing')], customer: 'silver', region: 'NY' }, { lines: [L(1000, 1)], customer: 'gold', region: 'TX' }, { lines: [L(5, 1)], customer: 'nobody', region: undefined },
];
orders.forEach(o => t(() => { const a = JSON.stringify(golden(JSON.parse(JSON.stringify(o)))), b = JSON.stringify(inv.priceOrder(deepFreeze(JSON.parse(JSON.stringify(o))))); if (a !== b) throw new Error('ne'); }));
t(() => eq(inv.linePrice({ price: 10, qty: 10 }), 95)); t(() => eq(inv.linePrice({ price: 0.333, qty: 3 }), 1)); t(() => eq(inv.subtotal([{ price: 1.5, qty: 2 }, { price: 2, qty: 1 }]), 5));
t(() => eq(inv.discountFor(600, 'gold'), 80)); t(() => eq(inv.discountFor(100, 'silver'), 5)); t(() => eq(inv.discountFor(100, 'none'), 0)); t(() => eq(inv.discountFor(520, 'none'), 20));
t(() => eq(inv.taxFor({ lines: [{ price: 100, qty: 1 }], region: 'CA' }, 100, 0), 7.25)); t(() => eq(inv.taxFor({ lines: [{ price: 100, qty: 1, category: 'clothing' }], region: 'NY' }, 100, 0), 0));
t(() => { const src = fs.readFileSync('./invoice.mjs', 'utf8'); eq((src.match(/0\\.95/g) || []).length, 1); });
t(() => { const src = fs.readFileSync('./invoice.mjs', 'utf8'); eq((src.match(/export function/g) || []).length >= 5, true); });
console.log('SCORE ' + ok + '/' + n);`;

export const hardCases = [
  { id: 'hard-multifile', job: 'hard', ref: MULTI_REF, grade: gradeFiles(['money.mjs', 'cart.mjs', 'report.mjs'], MULTI_T),
    prompt: `Three small modules. Extend them with multi-currency support. Current files:\n\n${named('money.mjs', MONEY0)}\n\n${named('cart.mjs', CART0)}\n\n${named('report.mjs', REPORT0)}\n\nRequirements:\n1. money.mjs: fmt(cents, currency = 'USD'). "cents" is the amount in the currency's minor unit. USD -> '$1,234.50'; EUR -> '1.234,50 \u20ac' (dot thousands, comma decimals, symbol AFTER, one space); JPY has no minor unit -> '\u00a51,235'. Negative amounts put '-' first ('-$5.00', '-2,50 \u20ac'). Unknown currency throws RangeError. Do not use Intl.\n2. cart.mjs: createCart(currency = 'USD') (unknown currency throws at creation); the cart object exposes the property \`currency\`; lines() formats with that currency. add() throws RangeError unless cents is an integer >= 0 and qty an integer >= 1; adding the same name AND same cents again merges into the existing row (qty summed) instead of adding a row. New method count() = total quantity. total() is unchanged.\n3. report.mjs: receipt(cart, { header } = {}). Output lines: optional header (uppercased) first, then lines(), then 'ITEMS <count>', then 'TOTAL <formatted total in the cart currency>', joined with '\\n'.\nUpdate every file that needs it; keep the imports correct.\n\nReply with ALL THREE complete files, each in its own \`\`\`js block whose FIRST line is a comment naming the file, exactly: // FILE: money.mjs  (then cart.mjs, report.mjs). No other code blocks.` },
  { id: 'hard-async', job: 'hard', ref: fence(POOL_REF), grade: gradeScore('pool.mjs', POOL_T),
    prompt: `This promise pool has several concurrency and error-handling bugs. Fix it so it follows the spec below, keeping the export name and signature.\n\n${fence(POOL_BUG)}\n\nSpec for mapLimit(items, limit, fn):\n- Returns a promise for the results array IN INPUT ORDER (results[i] belongs to items[i]).\n- Calls fn(item, index) for items in index order, with at most \`limit\` calls in flight; the next call starts as soon as a slot frees.\n- fn may return a plain value or a promise.\n- If any call rejects, or fn throws synchronously, the returned promise rejects with the FIRST such error and NO further calls are started afterwards (calls already in flight just finish and are ignored; later errors must not surface).\n- limit must be a positive integer, otherwise the promise rejects with RangeError (it must never hang). Empty items resolves [].\n\n${JSB}` },
  { id: 'hard-cron', job: 'hard', ref: fence(CRON_REF), grade: gradeScore('cron.mjs', CRON_T),
    prompt: `Implement cron.mjs exporting parseCron(expr) and matches(expr, date).\n\nparseCron(expr): expr is 5 whitespace-separated fields (leading/trailing whitespace allowed): minute hour day-of-month month day-of-week. Returns { minute, hour, dom, month, dow }, each a sorted array of unique integers.\nRanges: minute 0-59, hour 0-23, dom 1-31, month 1-12, dow 0-7 (0 and 7 both mean Sunday; the result only ever contains 0-6).\nEach field is a comma list of items; an item is  BASE or BASE/STEP  where BASE is '*', a number, or a range 'a-b' (inclusive), and STEP is a positive integer. '*' = the whole range (for dow: 0-6). A bare number with a step ('50/5') means from that number up to the field maximum (dow: 6) by STEP. A range with a step takes every STEP-th value from its start ('10-20/5' = 10,15,20). Range endpoints are checked against the field range BEFORE 7 is folded to 0 (so dow '5-7' = [0,5,6]).\nNames (case-insensitive) are allowed in month (JAN..DEC) and dow (SUN..SAT, SUN=0), also inside ranges and lists, but NOT in other fields.\nThrow SyntaxError for: wrong field count, empty list items, non-numeric/unknown tokens, STEP that is 0 or not an integer, more than one '/' or more than one '-' in an item. Throw RangeError for out-of-range values and reversed ranges (a > b).\n\nmatches(expr, date): true when the UTC minute, hour and month of \`date\` are in the parsed sets AND the day rule holds. Day rule (Vixie cron): if either the raw dom field or the raw dow field starts with '*', BOTH dom and dow must match; otherwise the day matches when EITHER dom OR dow matches. Use getUTC* methods.\n\n${JSB}` },
  { id: 'hard-cache', job: 'hard', ref: fence(CACHE_REF), grade: gradeScore('cache.mjs', CACHE_T),
    prompt: `Implement cache.mjs exporting createCache({ max = Infinity, ttl = Infinity, now = Date.now, onEvict } = {}): an LRU cache with per-entry TTL and an injectable clock.\n- max must be a number >= 1, else throw RangeError. ttl and now() are in the same unit (ms).\n- An entry set at time T with ttl X is alive while now() < T + X; at now() >= T + X it is expired (so ttl 0 is expired immediately; ttl Infinity never expires). set(key, value, { ttl }) may override the default ttl for that entry.\n- Methods: get(k), peek(k), has(k), set(k, v, opts) (returns the cache, chainable), delete(k) -> boolean, size(), keys(), clear().\n- get() of a live entry returns the value and makes it most recently used. peek() and has() do NOT change recency. Missing or expired -> get/peek return undefined, has returns false. A stored value of undefined still counts as present for has() and size().\n- set() on an existing key replaces value AND ttl and makes it most recently used (no callback). When the size exceeds max after a set, FIRST remove all expired entries (callback reason 'expire', oldest first), THEN evict least-recently-used entries until size <= max (reason 'evict').\n- Expired entries are removed lazily: get/peek/has/delete of an expired key removes it (reason 'expire'); size() and keys() purge all expired entries first (reason 'expire'). delete() returns false for a missing or expired key, true otherwise, and never calls onEvict for a live key. clear() calls nothing.\n- onEvict(key, value, reason) is called only for reasons 'expire' and 'evict'.\n- keys() returns live keys, most recently used FIRST.\n\n${JSB}` },
  { id: 'hard-debug', job: 'hard', ref: fence(DUR_REF), grade: gradeScore('duration.mjs', DUR_T),
    prompt: `The tests for duration.mjs fail. Find the root causes and fix the file. The comments above the functions are the spec. Do not change the tests or the exports.\n\nTest output:\n\`\`\`\n${DUR_OUT}\n\`\`\`\n\nduration.mjs:\n${fence(DUR_BUG)}\n\nNote: the stack traces name formatDuration and parseDuration, but the defect that makes the formatDuration tests fail is not in formatDuration itself. Fix every defect the spec comments rule out.\n\n${JSB}` },
  { id: 'hard-refactor', job: 'hard', ref: fence(INV_REF), grade: gradeScore('invoice.mjs', INV_T, 0.7, { 'orig.mjs': INV_ORIG }),
    prompt: `Refactor priceOrder in invoice.mjs. It has duplicated line-price logic and one giant body. Behaviour must stay EXACTLY the same, including every rounding step and quirk: the existing tests compare the new priceOrder against the original on many orders (frozen inputs, so never mutate input) and must keep passing. Do not weaken or edit any test.\n\n${fence(INV_ORIG)}\n\nRequired structure (all exported from invoice.mjs, same file):\n- linePrice(line): rounded price of one line (bulk discount included). The bulk factor 0.95 must appear exactly ONCE in the file.\n- subtotal(lines): sum of linePrice over the lines.\n- discountFor(sub, customer): the rounded discount.\n- taxFor(order, sub, disc): the rounded tax (same formula as now).\n- priceOrder(order): composes the helpers and returns the same { subtotal, discount, tax, total } object as before.\n\n${JSB}` },
];
