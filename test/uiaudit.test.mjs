// UI audit tooling: fixture pages with known defects run through the real headless browser path of lc browse
// (skipped with a message when no Edge/Chrome is installed), plus vdiff / crop / marks on generated PNGs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as kit from '../bin/testkit.mjs';
import * as ua from '../bin/uiaudit.mjs';
import * as uq from '../bin/uiqa.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures', 'ui');
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcui-')));
const hasBrowser = !!kit.browserPath();
const skipMsg = hasBrowser ? false : 'no Edge/Chrome found: UI audit browser tests skipped';
const PAGES = ['overlap', 'small-target', 'small-text', 'clipped', 'low-contrast', 'no-name', 'wide', 'canvas', 'clean'];

let run = null; // one browser run over all fixtures
async function audits() {
  if (run) return run;
  const out = tmp();
  const steps = PAGES.flatMap(p => [{ goto: pathToFileURL(path.join(FIX, p + '.html')).href }, { audit: { name: p } }]);
  const r = await kit.runBrowserCheck({ name: 'fixtures', url: pathToFileURL(path.join(FIX, 'clean.html')).href, viewport: '390x844', mobile: true, steps }, { outDir: out, repo: out });
  assert.ok(r.steps.every(s => s.ok), JSON.stringify(r.steps.filter(s => !s.ok)));
  run = { r, by: Object.fromEntries(r.audits.map(a => [a.name, a.json])), out };
  return run;
}
const types = j => [...new Set(j.issues.map(i => i.type))].sort();

test('overlap: two partly overlapping buttons', { skip: skipMsg }, async () => {
  const j = (await audits()).by.overlap;
  assert.ok(j.counts.overlap >= 1, JSON.stringify(j.issues));
  assert.match(j.issues.find(i => i.type === 'overlap').detail, /with button/);
});
test('small-target: 24px button', { skip: skipMsg }, async () => {
  const j = (await audits()).by['small-target'];
  assert.equal(j.counts['small-target'], 1, JSON.stringify(j.issues));
  assert.match(j.issues[0].detail, /24x24/);
  assert.deepEqual(types(j), ['small-target']);
});
test('small-text: 9px text', { skip: skipMsg }, async () => {
  const j = (await audits()).by['small-text'];
  assert.equal(j.counts['small-text'], 1, JSON.stringify(j.issues));
  assert.match(j.issues[0].detail, /9px/);
});
test('clipped-text: ellipsis label', { skip: skipMsg }, async () => {
  const j = (await audits()).by.clipped;
  assert.equal(j.counts['clipped-text'], 1, JSON.stringify(j.issues));
  assert.equal(j.counts['overflow-x'] || 0, 0, 'clipped text must not also be reported as overflow-x');
});
test('low-contrast: pale grey on white', { skip: skipMsg }, async () => {
  const j = (await audits()).by['low-contrast'];
  assert.equal(j.counts['low-contrast'], 1, JSON.stringify(j.issues));
  assert.match(j.issues[0].detail, /ratio 2\.\d+/);
});
test('no-name: icon button without label', { skip: skipMsg }, async () => {
  const j = (await audits()).by['no-name'];
  assert.equal(j.counts['no-name'], 1, JSON.stringify(j.issues));
});
test('overflow-x: page wider than the viewport', { skip: skipMsg }, async () => {
  const j = (await audits()).by.wide;
  const i = j.issues.find(x => x.type === 'overflow-x');
  assert.ok(i, JSON.stringify(j.issues));
  assert.match(i.detail, /page is 6\d\dpx wide, viewport 390px/);
});
test('canvas scene hook: overlapping labels and offscreen item are found', { skip: skipMsg }, async () => {
  const j = (await audits()).by.canvas;
  assert.equal(j.scene.length, 3);
  const so = j.issues.filter(i => i.type === 'scene-overlap');
  assert.equal(so.length, 1, JSON.stringify(j.issues));
  assert.match(so[0].sel + so[0].detail, /tavern.*smithy/);
  assert.ok(j.issues.some(i => i.type === 'scene-offscreen' && i.sel === 'scene:farm'), 'farm at x 340..440 is partly outside 390');
});
test('clean page: zero issues (false positives matter)', { skip: skipMsg }, async () => {
  const j = (await audits()).by.clean;
  assert.equal(j.total, 0, 'false positives: ' + JSON.stringify(j.issues, null, 1));
  assert.match(j.axTree, /button "Build"/);
  assert.match(j.axTree, /textbox "Town name" value="Oakvale"/);
  assert.match(j.axTree, /heading L1 "Harbour town"/);
  assert.match(j.axTree, /link "harvest report"/);
});
test('summarize: compact numbered text', { skip: skipMsg }, async () => {
  const t = ua.summarize((await audits()).by.overlap, { maxLines: 5 });
  assert.match(t, /^UI audit .* viewport 390x844@\d/);
  assert.match(t, /#1 \w/);
  assert.match(t, /accessibility tree:/);
});
test('audit step: max limit fails the step, files are written', { skip: skipMsg }, async () => {
  const out = tmp();
  const r = await kit.runBrowserCheck({ name: 'limits', url: pathToFileURL(path.join(FIX, 'small-text.html')).href, steps: [{ audit: { name: 'x', max: { 'small-text': 0 } } }] }, { outDir: out, repo: out });
  assert.equal(r.ok, false);
  assert.match(r.steps.find(s => !s.ok).error, /small-text 1 > 0/);
  assert.ok(fs.existsSync(path.join(out, 'audit-x.json')) && fs.existsSync(path.join(out, 'audit-x.txt')));
  const ok = await kit.runBrowserCheck({ name: 'limits2', url: pathToFileURL(path.join(FIX, 'clean.html')).href, steps: [{ audit: { name: 'c', max: { '*': 0 } } }] }, { outDir: tmp(), repo: out });
  assert.equal(ok.ok, true, kit.browserSummary(ok));
});
test('shot baseline: missing -> note, accepted -> identical, changed page -> fails', { skip: skipMsg }, async () => {
  const repo = tmp(), url = pathToFileURL(path.join(FIX, 'clean.html')).href;
  const mk = u => kit.runBrowserCheck({ name: 'bl', url: u, viewport: '390x844', steps: [{ shot: 'home', baseline: true }] }, { outDir: tmp(), repo });
  const first = await mk(url);
  assert.ok(first.ok && /no baseline "home"/.test(first.vdiffs[0].text));
  uq.acceptBaseline(repo, 'home', first.shots[0]);
  const same = await mk(url);
  assert.ok(same.ok, kit.browserSummary(same));
  const diff = await mk(pathToFileURL(path.join(FIX, 'overlap.html')).href);
  assert.equal(diff.ok, false);
  assert.match(kit.browserSummary(diff), /differs from baseline/);
});

// ---------- vdiff / crop (no browser needed) ----------
const { PNG } = (await import('node:module')).createRequire(path.join(HERE, '..', 'runtime', 'browser', 'package.json'))('pngjs');
function mkPng(w, h, rects = [], bg = [255, 255, 255]) {
  const p = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) p.data.set([...bg, 255], i * 4);
  for (const [x, y, rw, rh, c] of rects) for (let yy = y; yy < y + rh; yy++) for (let xx = x; xx < x + rw; xx++) p.data.set([...c, 255], (yy * w + xx) * 4);
  return p;
}
const wr = (d, n, p) => { const f = path.join(d, n); fs.writeFileSync(f, PNG.sync.write(p)); return f; };

test('vdiff: identical images, two separate changed regions, crops written', async () => {
  const d = tmp();
  const a = wr(d, 'a.png', mkPng(200, 120, [[10, 10, 30, 20, [0, 0, 0]]]));
  const same = await uq.vdiff(a, a);
  assert.equal(same.changedPixels, 0); assert.equal(same.regions.length, 0);
  const b = wr(d, 'b.png', mkPng(200, 120, [[10, 10, 30, 20, [0, 0, 0]], [20, 20, 12, 12, [255, 0, 0]], [150, 80, 20, 20, [0, 0, 255]]]));
  const r = await uq.vdiff(a, b, { out: path.join(d, 'diff.png') });
  assert.equal(r.regions.length, 2, JSON.stringify(r.regions));
  assert.ok(r.changedPct > 1 && r.changedPct < 10);
  const big = r.regions.find(g => g.box[0] > 100);
  assert.deepEqual(big.box, [150, 80, 20, 20]);
  assert.ok(fs.existsSync(path.join(d, 'diff.png')) && fs.existsSync(path.join(d, 'diff-r1.png')) && fs.existsSync(path.join(d, 'diff-r2.png')));
  const crop = PNG.sync.read(fs.readFileSync(path.join(d, 'diff-r1.png')));
  assert.ok(crop.width > 4 && (crop.width - 4) % 2 === 0, 'side by side before|after at x2');
  assert.match(uq.vdiffText(r), /2 more|r1 \[/);
});
test('vdiff: different sizes reported, overlap compared; baselines accept/compare', async () => {
  const d = tmp();
  const a = wr(d, 'a.png', mkPng(100, 100)), b = wr(d, 'b.png', mkPng(100, 140, [[5, 5, 10, 10, [0, 0, 0]]]));
  const r = await uq.vdiff(a, b);
  assert.ok(r.sizeChanged && r.changedPixels === 100);
  assert.match(uq.vdiffText(r), /SIZE CHANGED 100x100 -> 100x140/);
  assert.ok(!fs.existsSync(uq.baselinePath(d, 'n')));
  uq.acceptBaseline(d, 'n', a);
  assert.ok(fs.existsSync(path.join(d, '.lc', 'qa', 'baselines', 'n.png')));
});
test('crop: scales nearest-neighbour; marks draw boxes and report a legend', () => {
  const p = mkPng(100, 100, [[20, 20, 10, 10, [0, 128, 0]]]);
  const c = uq.cropWithMarks(p, [10, 10, 40, 40], 3, null);
  assert.deepEqual([c.png.width, c.png.height], [120, 120]);
  const px = (png, x, y) => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 3)];
  assert.deepEqual(px(c.png, 40, 40), [0, 128, 0]); // (20,20) -> (10*3,10*3)+
  const audit = { viewport: { dpr: 1 }, issues: [{ n: 7, type: 'overlap', sel: '#a', box: [20, 20, 10, 10] }, { n: 8, type: 'small-text', sel: '#far', box: [90, 90, 5, 5] }] };
  const m = uq.cropWithMarks(p, [10, 10, 40, 40], 3, audit);
  assert.deepEqual(m.legend, ['7: overlap #a']);
  assert.deepEqual(px(m.png, 30, 30), [245, 130, 48]); // 2px outline starts at (10*3,10*3)
  assert.notDeepEqual(px(m.png, 40, 40), [0, 128, 0]);
});

test('deliberate stack: modal over page is not an overlap; the covered button underneath is reported as covered', { skip: skipMsg }, async () => {
  const out = tmp();
  const r = await kit.runBrowserCheck({ name: 'modal', url: pathToFileURL(path.join(FIX, 'modal.html')).href, viewport: '390x844', mobile: true, steps: [{ audit: { name: 'm' } }] }, { outDir: out, repo: out });
  const j = r.audits[0].json;
  assert.equal(j.counts.overlap || 0, 0, JSON.stringify(j.issues));
  assert.ok(j.issues.some(i => i.type === 'covered' && /Buy grain/.test(i.text)), JSON.stringify(j.issues));
  assert.match(j.axTree, /dialog "Confirm"/);
});
test('axe: unlabeled input is reported as an axe violation', { skip: skipMsg }, async () => {
  const out = tmp(), f = path.join(out, 'axe.html');
  fs.writeFileSync(f, '<!doctype html><html lang="en"><head><title>t</title></head><body><main><input style="height:44px;width:200px"><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="50" height="50"></main></body></html>');
  const r = await kit.runBrowserCheck({ name: 'axe', url: pathToFileURL(f).href, steps: [{ audit: { name: 'a', axe: true } }] }, { outDir: out, repo: out });
  const ids = r.audits[0].json.axe.map(v => v.id);
  assert.ok(ids.includes('label') && ids.includes('image-alt'), ids.join(','));
  assert.match(ua.summarize(r.audits[0].json), /^axe: \d+ violation\(s\)\n(.*\n)*\s+label\(/m);
});
test('browser_audit tool (in-VM tool code run on the host browser): text summary + json file', { skip: skipMsg }, async () => {
  const http = await import('node:http');
  const srv = http.createServer((q, s) => { const p = path.join(FIX, path.basename(q.url.split('?')[0]) || 'clean.html'); if (fs.existsSync(p)) { s.writeHead(200, { 'content-type': 'text/html' }); s.end(fs.readFileSync(p)); } else { s.writeHead(404); s.end(); } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const bt = await import('../bin/browsertools.mjs');
  const out = tmp();
  const tools = bt.makeBrowserTools({ url: `http://127.0.0.1:${srv.address().port}/`, outDir: out, opts: { executablePath: kit.browserPath(), viewport: '390x844' } });
  try {
    assert.ok(tools.defs.some(d => d.function.name === 'browser_audit'));
    assert.match(await tools.call('browser_goto', JSON.stringify({ path: '/small-text.html' })), /opened/);
    const t = await tools.call('browser_audit', '{}');
    assert.match(t, /small-text/, t);
    const m = /\(audit json saved: (.+)\)/.exec(t);
    assert.ok(m && fs.existsSync(m[1]), 'json saved next to the screenshots');
    assert.equal(JSON.parse(fs.readFileSync(m[1], 'utf8')).counts['small-text'], 1);
    assert.match(await tools.call('browser_audit', JSON.stringify({ root: '#nope' })), /root selector not found/);
  } finally { await tools.close(); srv.close(); }
});
