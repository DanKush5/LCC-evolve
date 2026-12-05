// Longer / harder battery: bigger modules and multi-bug fixes, graded by the FRACTION of checks that pass
// (pass = score >= 0.7: "close enough" counts). Run: node eval/run.mjs run --suite long --label X [--think off|high]
import * as L from './lib.mjs';

const harness = (imports, checks) => `${imports}\nlet ok = 0, n = 0;\nconst t = (fn) => { n++; try { fn(); ok++; } catch (e) {} };\nconst eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error('ne'); };\nconst thr = (fn) => { try { fn(); } catch (e) { return; } throw new Error('no throw'); };\n${checks}\nconsole.log('SCORE ' + ok + '/' + n);`;
const gradeScore = (file, test, need = 0.7) => async text => {
  const code = L.code(text); if (!code) return { pass: false, score: 0, note: 'no code block' };
  const r = L.runNode({ [file]: code, 'test.mjs': test }, 'test.mjs', 20000);
  const m = /SCORE (\d+)\/(\d+)/.exec(r.out); if (!m) return { pass: false, score: 0, note: 'did not run: ' + r.out.slice(0, 160) };
  const score = +m[1] / +m[2]; return { pass: score >= need, score: +score.toFixed(2), note: `score ${m[1]}/${m[2]}` };
};
const JSB = 'Reply with the complete file in ONE ```js block (ES module, exactly the exports named), no other code blocks.';
const fence = s => '```js\n' + s + '\n```';

// ---- long-expr
const EXPR_T = harness(`import { evaluate } from './expr.mjs';`, `
t(() => eq(evaluate('1+2*3'), 7)); t(() => eq(evaluate('(1+2)*3'), 9)); t(() => eq(evaluate('2^3^2'), 512)); t(() => eq(evaluate('-2^2'), -4));
t(() => eq(evaluate('10/4'), 2.5)); t(() => eq(evaluate('7%4'), 3)); t(() => eq(evaluate('2*-3'), -6)); t(() => eq(evaluate('--3'), 3));
t(() => eq(evaluate('x*y+1', { x: 3, y: 4 }), 13)); t(() => eq(evaluate('max(1,5,3)'), 5)); t(() => eq(evaluate('min(4,2)'), 2)); t(() => eq(evaluate('abs(-3.5)'), 3.5));
t(() => eq(evaluate('sqrt(16)+.5'), 4.5)); t(() => eq(evaluate(' 1 +  2 '), 3)); t(() => eq(evaluate('max(1,min(2,3))*2'), 4)); t(() => eq(evaluate('8/2/2'), 2)); t(() => eq(evaluate('2*(3+4)*5'), 70));
t(() => thr(() => evaluate('1+'))); t(() => thr(() => evaluate('(1'))); t(() => thr(() => evaluate('1/0'))); t(() => thr(() => evaluate('z+1'))); t(() => thr(() => evaluate('foo(1)'))); t(() => thr(() => evaluate('1 2')));`);
const EXPR_REF = `export function evaluate(src, vars = {}) {
  const toks = []; const re = /\\s*(?:(\\d*\\.?\\d+)|([A-Za-z_]\\w*)|(.))/gy; let m;
  while (re.lastIndex < src.length && (m = re.exec(src))) { if (m[1] !== undefined) toks.push({ n: +m[1] }); else if (m[2]) toks.push({ id: m[2] }); else toks.push({ op: m[3] }); }
  let i = 0; const peek = () => toks[i], op = o => toks[i] && toks[i].op === o;
  const fail = m => { throw new Error('Syntax error: ' + m); };
  const FN = { min: Math.min, max: Math.max, abs: Math.abs, sqrt: Math.sqrt };
  function expr() { let v = term(); while (op('+') || op('-')) { const o = toks[i++].op; const r = term(); v = o === '+' ? v + r : v - r; } return v; }
  function term() { let v = unary(); while (op('*') || op('/') || op('%')) { const o = toks[i++].op; const r = unary(); if ((o === '/' || o === '%') && r === 0) throw new Error('Division by zero'); v = o === '*' ? v * r : o === '/' ? v / r : v % r; } return v; }
  function unary() { if (op('-')) { i++; return -unary(); } if (op('+')) { i++; return unary(); } return pow(); }
  function pow() { const b = atom(); if (op('^')) { i++; return Math.pow(b, unary()); } return b; }
  function atom() { const k = toks[i++]; if (!k) fail('unexpected end');
    if (k.n !== undefined) return k.n;
    if (k.id) { if (op('(')) { i++; const a = []; if (!op(')')) { do { a.push(expr()); } while (op(',') && i++); } if (!op(')')) fail('missing )'); i++; if (!FN[k.id]) throw new Error('Unknown function ' + k.id); return FN[k.id](...a); } if (!(k.id in vars)) throw new Error('Unknown variable ' + k.id); return vars[k.id]; }
    if (k.op === '(') { const v = expr(); if (!op(')')) fail('missing )'); i++; return v; }
    fail('unexpected ' + k.op); }
  const v = expr(); if (i < toks.length) fail('trailing input'); return v;
}`;

// ---- long-ledger
const LEDGER_T = harness(`import { createLedger } from './ledger.mjs';`, `
const mk = () => { const l = createLedger(100); l.deposit('a', 500, '2024-01-01'); l.deposit('b', 50, '2024-01-02'); return l; };
t(() => eq(mk().balance('a'), 500)); t(() => eq(mk().balance('zzz'), 0));
t(() => { const l = mk(); l.withdraw('a', 200, '2024-01-03'); eq(l.balance('a'), 300); });
t(() => { const l = mk(); l.withdraw('b', 140, '2024-01-03'); eq(l.balance('b'), -90); });
t(() => { const l = mk(); thr(() => l.withdraw('b', 151, '2024-01-03')); eq(l.balance('b'), 50); });
t(() => { const l = mk(); l.transfer('a', 'b', 100, '2024-01-04'); eq([l.balance('a'), l.balance('b')], [400, 150]); });
t(() => { const l = mk(); thr(() => l.transfer('b', 'a', 1000, '2024-01-04')); eq([l.balance('a'), l.balance('b')], [500, 50]); eq(l.history('a').length, 1); });
t(() => { const l = mk(); thr(() => l.deposit('a', -5, '2024-01-05')); thr(() => l.deposit('a', 0, '2024-01-05')); thr(() => l.withdraw('a', NaN, '2024-01-05')); });
t(() => { const l = mk(); l.withdraw('a', 100, '2024-02-01'); eq(l.balance('a', '2024-01-31'), 500); eq(l.balance('a', '2024-02-01'), 400); eq(l.balance('a', '2023-12-31'), 0); });
t(() => { const l = mk(); l.transfer('a', 'b', 10, '2024-01-04'); eq(l.history('a').map(e => e.type), ['deposit', 'transfer-out']); eq(l.history('b').map(e => e.type), ['deposit', 'transfer-in']); });
t(() => { const l = mk(); l.withdraw('a', 1, '2024-02-01'); l.deposit('a', 2, '2024-03-01'); eq(l.history('a', { type: 'deposit' }).length, 2); eq(l.history('a', { from: '2024-02-01', to: '2024-02-28' }).length, 1); });
t(() => { const l = mk(); l.withdraw('a', 25.5, '2024-01-10'); const s = l.statement('a').split('\\n'); eq(s.length, 2); eq(s[1], '2024-01-10 withdraw          25.50     474.50'); });
t(() => { const l = mk(); eq(l.statement('a').split('\\n')[0], '2024-01-01 deposit          500.00     500.00'); });
t(() => { const l = mk(); eq(l.history('a')[0], { type: 'deposit', amount: 500, date: '2024-01-01' }); });`);
const LEDGER_REF = `export function createLedger(overdraftLimit = 0) {
  const acc = new Map();
  const get = a => { if (!acc.has(a)) acc.set(a, []); return acc.get(a); };
  const bal = (a, asOf) => (acc.get(a) || []).filter(e => !asOf || e.date <= asOf).reduce((s, e) => s + (e.type === 'deposit' || e.type === 'transfer-in' ? e.amount : -e.amount), 0);
  const check = amt => { if (typeof amt !== 'number' || !Number.isFinite(amt) || amt <= 0) throw new Error('invalid amount'); };
  const canTake = (a, amt) => bal(a) - amt >= -overdraftLimit;
  return {
    deposit(a, amt, date) { check(amt); get(a).push({ type: 'deposit', amount: amt, date }); },
    withdraw(a, amt, date) { check(amt); if (!canTake(a, amt)) throw new Error('insufficient funds'); get(a).push({ type: 'withdraw', amount: amt, date }); },
    transfer(from, to, amt, date) { check(amt); if (!canTake(from, amt)) throw new Error('insufficient funds'); get(from).push({ type: 'transfer-out', amount: amt, date }); get(to).push({ type: 'transfer-in', amount: amt, date }); },
    balance: bal,
    history(a, f = {}) { return (acc.get(a) || []).filter(e => (!f.type || e.type === f.type) && (!f.from || e.date >= f.from) && (!f.to || e.date <= f.to)).map(e => ({ ...e })); },
    statement(a) { let run = 0; return (acc.get(a) || []).map(e => { run += e.type === 'deposit' || e.type === 'transfer-in' ? e.amount : -e.amount; return e.date + ' ' + e.type.padEnd(12) + ' ' + e.amount.toFixed(2).padStart(10) + ' ' + run.toFixed(2).padStart(10); }).join('\\n'); },
  };
}`;

// ---- long-cart: five planted bugs
const CART_BUG = `// Shopping cart helpers. Items: { name, price, qty }.
export function paginate(items, page, size) {
  // pages are 1-based
  const start = page * size;
  return items.slice(start, start + size);
}
export function sortedByPrice(items) {
  // must return a NEW array, sorted ascending by price; the input must not change
  return items.sort((a, b) => a.price - b.price);
}
export function total(items, taxRate) {
  // sum of price*qty, plus tax, rounded to 2 decimals (half up)
  const sub = items.reduce((s, i) => s + i.price * i.qty, 0);
  return Math.floor(sub * (1 + taxRate) * 100) / 100;
}
export function search(items, q) {
  // case-insensitive substring match on name
  return items.filter(i => i.name.includes(q));
}
export function applyCoupon(amount, code) {
  // SAVE10 = 10% off; FIVE = 5 off; the result is never below 0; unknown code = unchanged
  if (code === 'SAVE10') return amount * 0.9;
  if (code === 'FIVE') return amount - 5;
  return amount;
}`;
const CART_FIX = CART_BUG.replace('page * size', '(page - 1) * size').replace('items.sort(', '[...items].sort(').replace('Math.floor(sub', 'Math.round(sub').replace('i.name.includes(q)', 'i.name.toLowerCase().includes(String(q).toLowerCase())').replace('return amount - 5;', 'return Math.max(0, amount - 5);');
const CART_T = harness(`import { paginate, sortedByPrice, total, search, applyCoupon } from './cart.mjs';`, `
const it = [{ name: 'Apple', price: 3, qty: 2 }, { name: 'banana', price: 1.25, qty: 4 }, { name: 'Cherry', price: 10, qty: 1 }];
t(() => eq(paginate([1,2,3,4,5], 1, 2), [1,2])); t(() => eq(paginate([1,2,3,4,5], 3, 2), [5]));
t(() => { const c = [...it]; const s = sortedByPrice(c); eq(s.map(x => x.price), [1.25, 3, 10]); eq(c.map(x => x.price), [3, 1.25, 10]); });
t(() => eq(total(it, 0), 21)); t(() => eq(total([{ name: 'x', price: 0.1, qty: 1 }], 0.05), 0.11)); t(() => eq(total([{ name: 'x', price: 9.99, qty: 1 }], 0.1), 10.99));
t(() => eq(search(it, 'APP').length, 1)); t(() => eq(search(it, 'an').map(x => x.name), ['banana']));
t(() => eq(applyCoupon(3, 'FIVE'), 0)); t(() => eq(applyCoupon(100, 'SAVE10'), 90)); t(() => eq(applyCoupon(7, 'NOPE'), 7));`);

export const longCases = [
  { id: 'long-expr', job: 'long', ref: fence(EXPR_REF), prompt: `Implement \`evaluate(src, vars = {})\` in expr.mjs: a safe arithmetic expression evaluator (no eval/Function).\nSupport: numbers (3, 3.5, .5), + - * / % (left-assoc), ^ (power, RIGHT-assoc, binds tighter than unary minus on its left: -2^2 is -4), unary + and -, parentheses, variables from vars, functions min(...), max(...) (any number of args), abs(x), sqrt(x); whitespace is ignored.\nThrow an Error for: syntax errors (e.g. "1+", "(1", "1 2"), unknown variable, unknown function, division or modulo by zero.\n${JSB}`, grade: gradeScore('expr.mjs', EXPR_T) },
  { id: 'long-ledger', job: 'long', ref: fence(LEDGER_REF), prompt: `Implement \`createLedger(overdraftLimit = 0)\` in ledger.mjs. It returns an object with:\n- deposit(acct, amount, date), withdraw(acct, amount, date), transfer(from, to, amount, date); dates are 'YYYY-MM-DD' strings. Accounts are created on first use; unknown accounts have balance 0.\n- amount must be a finite number > 0 else throw Error('invalid amount'). withdraw/transfer-out throw Error('insufficient funds') if the balance after would be below -overdraftLimit; a failed call changes nothing (transfer is atomic).\n- balance(acct, asOf?) = balance counting only entries with date <= asOf (all entries when asOf is omitted).\n- history(acct, {type?, from?, to?}) returns copies of entries in the order they were made, each {type, amount, date}, type one of 'deposit','withdraw','transfer-in','transfer-out'; filter by type and inclusive date range.\n- statement(acct) returns one line per entry joined by '\\n': \`\${date} \${type.padEnd(12)} \${amount.toFixed(2).padStart(10)} \${runningBalance.toFixed(2).padStart(10)}\`.\n${JSB}`, grade: gradeScore('ledger.mjs', LEDGER_T) },
  { id: 'long-cart', job: 'long', ref: fence(CART_FIX), prompt: `This file has several bugs relative to its own comments. Find and fix all of them.\n\n${fence(CART_BUG)}\n\n${JSB}`, grade: gradeScore('cart.mjs', CART_T) },
];
