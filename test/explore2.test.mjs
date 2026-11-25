// Explore v2: symbol tools, section search, comment styles, read window, scout fork (pure parts + mock server parts).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as x2 from '../bin/explore2.mjs';

const names = (t, rel) => x2.symbolsOf(t, rel).map(s => s.name);
const get = (t, rel, n) => x2.symbolsOf(t, rel).find(s => s.name === n);

test('symbols: TS/JS (functions, arrows, classes, methods, types, ranges, signatures)', () => {
  const t = `export interface Opts { a: number }
export function add(a: number, b: number): number {
  return a + b;
}
export const mul = (a: number, b: number): number => {
  return a * b;
};
class Box {
  size = 1;
  grow(by: number): void {
    this.size += by;
  }
}
export type Id = string | number;
`;
  assert.deepEqual(names(t, 'a.ts'), ['Opts', 'add', 'mul', 'Box', 'grow', 'Id']);
  const add = get(t, 'a.ts', 'add');
  assert.equal(add.line, 2); assert.equal(add.end, 4); assert.match(add.sig, /add\(a: number, b: number\): number/);
  assert.equal(get(t, 'a.ts', 'grow').parent, 'Box'); assert.equal(get(t, 'a.ts', 'Box').end, 13);
  assert.equal(get(t, 'a.ts', 'Id').end, 14);
});
test('symbols: Python', () => {
  const t = `import os\n\nclass Foo:\n    def bar(self, x):\n        return x\n\n    async def baz(self):\n        pass\n\ndef top(a,\n        b):\n    return a\n`;
  assert.deepEqual(names(t, 'm.py'), ['Foo', 'bar', 'baz', 'top']);
  assert.equal(get(t, 'm.py', 'Foo').end, 8); assert.equal(get(t, 'm.py', 'bar').end, 5); assert.equal(get(t, 'm.py', 'top').end, 12);
});
test('symbols: Go', () => {
  const t = `package x\n\ntype Server struct {\n\tport int\n}\n\nfunc (s *Server) Start(p int) error {\n\treturn nil\n}\n\nfunc helper() {}\n`;
  assert.deepEqual(names(t, 'x.go'), ['Server', 'Start', 'helper']);
  assert.equal(get(t, 'x.go', 'Server').end, 5); assert.equal(get(t, 'x.go', 'Start').end, 9); assert.match(get(t, 'x.go', 'Start').sig, /Start\(p int\) error/);
});
test('symbols: Rust', () => {
  const t = `pub struct P { x: i32 }\n\nimpl P {\n    pub fn new(x: i32) -> Self {\n        let c = 'a';\n        P { x }\n    }\n}\n\nfn main() {\n    println!("{}", "}");\n}\n`;
  assert.deepEqual(names(t, 'm.rs'), ['P', 'P', 'new', 'main']);
  assert.equal(get(t, 'm.rs', 'new').end, 7); assert.equal(get(t, 'm.rs', 'main').end, 12);
});
test('symbols: Java and C#', () => {
  const j = `public class Svc {\n    private int n;\n    public static String name(int a,\n                              int b) {\n        if (a > b) {\n            return "x";\n        }\n        return "y";\n    }\n}\n`;
  assert.deepEqual(names(j, 'Svc.java'), ['Svc', 'name']);
  assert.equal(get(j, 'Svc.java', 'name').end, 9); assert.match(get(j, 'Svc.java', 'name').sig, /name\(int a, int b\)/);
  const c = `namespace A {\n  public class Calc {\n    public async Task<int> RunAsync(string s) {\n      return 1;\n    }\n  }\n}\n`;
  assert.ok(names(c, 'Calc.cs').includes('Calc')); assert.ok(names(c, 'Calc.cs').includes('RunAsync'));
});
test('symbols: C and C++', () => {
  const t = `#define MAX 10\nstruct pt { int x; };\n\nstatic int add(int a, int b)\n{\n    return a + b;\n}\n\nint main(void) {\n    return add(1, 2);\n}\nclass W { public: void go(); };\n`;
  const n = names(t, 'm.c');
  for (const k of ['MAX', 'pt', 'add', 'main', 'W']) assert.ok(n.includes(k), k + ' in ' + n);
  assert.equal(get(t, 'm.c', 'add').end, 7);
});
test('symbols: unknown language returns nothing; outlineSigs null', () => {
  assert.deepEqual(x2.symbolsOf('foo bar', 'a.txt'), []); assert.equal(x2.outlineSigs('foo', 'a.txt'), null);
  const o = x2.outlineSigs('export function f(a: string): void {\n}\n', 'a.ts'); assert.match(o[0], /f\(a: string\): void/);
});
test('matchSymbols: exact, ci, prefix, Class.method', () => {
  const s = x2.symbolsOf('class A {\n  go() {\n  }\n}\nclass B {\n  go() {\n  }\n}\nfunction GoHome() {\n}\n', 'a.ts');
  assert.equal(x2.matchSymbols(s, 'go').length, 2); assert.equal(x2.matchSymbols(s, 'B.go')[0].line, 6);
  assert.equal(x2.matchSymbols(s, 'gohome')[0].name, 'GoHome'); assert.equal(x2.matchSymbols(s, 'nothing').length, 0);
});
test('findSymbol over files', () => {
  const files = [{ rel: 'a.ts', abs: '', text: () => 'export function alpha() {\n}\n' }, { rel: 'b.py', abs: '', text: () => 'def alpha():\n    pass\n' }, { rel: 'c.txt', abs: '', text: () => 'alpha' }];
  const r = x2.findSymbol(files, 'alpha'); assert.equal(r.total, 2); assert.match(x2.formatSymbolHit(r.hits[0]), /^a\.ts:1-2 {2}function/);
});
test('comment styles: markers written and recognised in every style', () => {
  const cases = [['a.ts', '//'], ['a.py', '#'], ['a.sql', '--'], ['a.html', '<!--'], ['a.css', '/*'], ['a.go', '//']];
  for (const [rel, open] of cases) {
    const m = x2.regionMarker(rel, 'my sec', 'does things'), e = x2.endRegionMarker(rel);
    assert.ok(m.startsWith(open), m); const r = x2.REGION_RE.exec(m); assert.ok(r, m); assert.equal(r[1], 'my sec: does things'); assert.ok(x2.ENDREGION_RE.test(e), e); assert.ok(x2.MARKER_LINE_RE.test(m) && x2.MARKER_LINE_RE.test(e));
  }
  assert.equal(x2.REGION_RE.exec('  {/* #region jsx part: x */}')[1], 'jsx part: x');
  assert.ok(x2.ENDREGION_RE.test('{/* #endregion */}'));
  assert.ok(!x2.REGION_RE.test('const regionRe = 1; // #region foo'));
});
test('rankSections: BM25 prefers label/description matches', () => {
  const secs = [
    { rel: 'a.ts', name: 'tax handlers', desc: 'computes monthly taxes and records the ledger', start: 1, end: 90, ids: ['taxrate', 'ledger'] },
    { rel: 'a.ts', name: 'render pass', desc: 'draws tiles on canvas', start: 91, end: 300, ids: ['canvas', 'tile'] },
    { rel: 'b.py', name: 'faction opinions', desc: 'opinion of each faction toward the ruler', start: 1, end: 50, ids: ['opinion'] },
  ];
  const r = x2.rankSections(secs, 'where are taxes computed');
  assert.equal(r[0].name, 'tax handlers'); assert.equal(x2.rankSections(secs, 'faction opinion')[0].rel, 'b.py');
  assert.equal(x2.rankSections(secs, 'zzzz').length, 0);
  assert.match(x2.formatSectionHit(r[0]), /^a\.ts#tax handlers {2}lines 1-90 {2}computes/);
});
test('insertionPointsIndent: python top-level boundaries', () => {
  const t = 'def a():\n    x = """\ntext\n"""\n    return x\n\ndef b():\n    pass\n';
  const p = x2.insertionPointsIndent(t);
  assert.ok(p[7].ok); assert.ok(!p[3].ok && !p[4].ok && !p[5].ok);
});
test('orderUserParts: knowledge, rules, brief', () => {
  assert.equal(x2.orderUserParts({ knowledge: 'K\n', rules: 'R\n', body: 'B' }), 'K\nR\nB');
});
