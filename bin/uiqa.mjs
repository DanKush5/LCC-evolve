// UI QA image tools: vdiff (pixel diff + changed regions + baselines), crop (zoom + audit marks), and the lc CLI
// wrappers for `lc ui-audit`, `lc vdiff`, `lc crop`. Host side only (the in-VM kit needs just uiaudit.mjs).
// Deps (runtime/browser, see THIRD-PARTY.md): pngjs (MIT), pixelmatch (ISC).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as ua from './uiaudit.mjs';
import { didYouMean } from './suggest.mjs';

const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BROWSER_RT = path.join(HOME, 'runtime', 'browser');
const req = createRequire(path.join(BROWSER_RT, 'package.json'));
const { PNG } = req('pngjs');
let _pm = null;
async function pixelmatch() { return _pm || (_pm = (await import(pathToFileURL(path.join(BROWSER_RT, 'node_modules', 'pixelmatch', 'index.js')).href)).default); }

export const readPng = f => PNG.sync.read(fs.readFileSync(f));
export function writePng(f, png) { fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true }); fs.writeFileSync(f, PNG.sync.write(png)); return f; }
const blank = (w, h, rgba = [255, 255, 255, 255]) => { const p = new PNG({ width: w, height: h }); for (let i = 0; i < w * h; i++) p.data.set(rgba, i * 4); return p; };

// Crop rectangle [x,y,w,h] out of a png (clamped to the image), scaled by an integer factor (nearest neighbour).
export function cropPng(png, [x, y, w, h], scale = 1) {
  const x0 = Math.max(0, Math.round(x)), y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(png.width, Math.round(x + w)), y1 = Math.min(png.height, Math.round(y + h));
  const cw = Math.max(1, x1 - x0), ch = Math.max(1, y1 - y0), s = Math.max(1, Math.round(scale));
  const out = new PNG({ width: cw * s, height: ch * s });
  for (let yy = 0; yy < ch * s; yy++) for (let xx = 0; xx < cw * s; xx++) {
    const sx = x0 + Math.floor(xx / s), sy = y0 + Math.floor(yy / s);
    const si = (sy * png.width + sx) * 4, di = (yy * out.width + xx) * 4;
    if (sx < png.width && sy < png.height) { out.data[di] = png.data[si]; out.data[di + 1] = png.data[si + 1]; out.data[di + 2] = png.data[si + 2]; out.data[di + 3] = png.data[si + 3]; }
  }
  return { png: out, rect: [x0, y0, cw, ch], scale: s };
}

// ---------- vdiff ----------
// Cluster changed pixels: 16px grid cells -> 8-connected components -> merge boxes closer than `gap` px.
export function regionsOf(mask, w, h, { cell = 16, gap = 16, max = 8 } = {}) {
  const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell), cnt = new Uint32Array(gw * gh);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) cnt[Math.floor(y / cell) * gw + Math.floor(x / cell)]++;
  const seen = new Uint8Array(gw * gh), boxes = [];
  for (let c = 0; c < gw * gh; c++) {
    if (!cnt[c] || seen[c]) continue;
    const st = [c]; seen[c] = 1; let n = 0, gx0 = gw, gy0 = gh, gx1 = -1, gy1 = -1;
    while (st.length) {
      const k = st.pop(), cx = k % gw, cy = (k - cx) / gw; n += cnt[k];
      gx0 = Math.min(gx0, cx); gx1 = Math.max(gx1, cx); gy0 = Math.min(gy0, cy); gy1 = Math.max(gy1, cy);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx, ny = cy + dy; if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        const nk = ny * gw + nx; if (cnt[nk] && !seen[nk]) { seen[nk] = 1; st.push(nk); }
      }
    }
    boxes.push({ x0: gx0 * cell, y0: gy0 * cell, x1: Math.min(w, (gx1 + 1) * cell), y1: Math.min(h, (gy1 + 1) * cell), n });
  }
  // tighten to real pixel bounds
  for (const b of boxes) {
    let x0 = b.x1, y0 = b.y1, x1 = b.x0, y1 = b.y0;
    for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) if (mask[y * w + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    b.x0 = x0; b.y0 = y0; b.x1 = x1 + 1; b.y1 = y1 + 1;
  }
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (a.x0 - gap < b.x1 && b.x0 - gap < a.x1 && a.y0 - gap < b.y1 && b.y0 - gap < a.y1) {
        a.x0 = Math.min(a.x0, b.x0); a.y0 = Math.min(a.y0, b.y0); a.x1 = Math.max(a.x1, b.x1); a.y1 = Math.max(a.y1, b.y1); a.n += b.n;
        boxes.splice(j, 1); merged = true; break outer;
      }
    }
  }
  boxes.sort((a, b) => b.n - a.n);
  return { total: boxes.length, regions: boxes.slice(0, max).map(b => ({ box: [b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0], pixels: b.n })) };
}

// Compare two png files. Different sizes: report it and compare the overlapping area.
export async function vdiff(aFile, bFile, { out = null, threshold = 0.1, pad = 16, scale = 2, maxRegions = 8 } = {}) {
  const A = readPng(aFile), B = readPng(bFile);
  const w = Math.min(A.width, B.width), h = Math.min(A.height, B.height);
  const sizeChanged = A.width !== B.width || A.height !== B.height;
  const a = cropPng(A, [0, 0, w, h], 1).png, b = cropPng(B, [0, 0, w, h], 1).png;
  const diff = new PNG({ width: w, height: h });
  const pm = await pixelmatch();
  const changed = pm(a.data, b.data, diff.data, w, h, { threshold, diffColor: [255, 0, 0], aaColor: [255, 255, 0] });
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = diff.data[i * 4] === 255 && diff.data[i * 4 + 1] === 0 && diff.data[i * 4 + 2] === 0 ? 1 : 0;
  const cl = regionsOf(mask, w, h, { max: maxRegions });
  const res = { aSize: [A.width, A.height], bSize: [B.width, B.height], sizeChanged, compared: [w, h], changedPixels: changed, changedPct: w * h ? (100 * changed) / (w * h) : 0, regions: cl.regions, regionsTotal: cl.total, files: [] };
  if (out) {
    res.files.push(writePng(out, diff));
    const stem = out.replace(/\.png$/i, '');
    cl.regions.forEach((r, i) => {
      const [x, y, rw, rh] = r.box, px = Math.max(0, x - pad), py = Math.max(0, y - pad);
      const box = [px, py, Math.min(w, x + rw + pad) - px, Math.min(h, y + rh + pad) - py];
      // before | after side by side (nearest-neighbour x scale), 4px separator
      const ca = cropPng(a, box, scale).png, cb = cropPng(b, box, scale).png;
      const side = blank(ca.width * 2 + 4, ca.height, [255, 0, 255, 255]);
      PNG.bitblt(ca, side, 0, 0, ca.width, ca.height, 0, 0); PNG.bitblt(cb, side, 0, 0, cb.width, cb.height, ca.width + 4, 0);
      r.crop = writePng(`${stem}-r${i + 1}.png`, side); res.files.push(r.crop);
    });
  }
  return res;
}
export function vdiffText(r, label = '') {
  const L = [`vdiff${label}: ${r.changedPct.toFixed(2)}% changed (${r.changedPixels} px of ${r.compared[0]}x${r.compared[1]})${r.sizeChanged ? `; SIZE CHANGED ${r.aSize.join('x')} -> ${r.bSize.join('x')}, compared the overlapping area` : ''}`];
  r.regions.forEach((g, i) => L.push(`  r${i + 1} [${g.box.join(',')}] ${g.pixels} px${g.crop ? ' -> ' + g.crop : ''}`));
  if (r.regionsTotal > r.regions.length) L.push(`  ... ${r.regionsTotal - r.regions.length} more region(s)`);
  if (!r.regions.length && !r.sizeChanged) L.push('  identical');
  return L.join('\n');
}
export const baselinePath = (repo, name) => path.join(path.resolve(repo || '.'), '.lc', 'qa', 'baselines', `${String(name).replace(/[^\w.-]/g, '_')}.png`);
export function acceptBaseline(repo, name, png) {
  const dst = baselinePath(repo, name); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(png, dst); return dst;
}

// ---------- crop + marks ----------
const DIGITS = { 0: '111101101101111', 1: '010110010010111', 2: '111001111100111', 3: '111001111001111', 4: '101101111001001', 5: '111100111001111', 6: '111100111101111', 7: '111001001001001', 8: '111101111101111', 9: '111101111001111' };
const PALETTE = { covered: [230, 25, 75], overlap: [245, 130, 48], 'scene-overlap': [245, 130, 48], 'overflow-x': [145, 30, 180], 'clipped-text': [70, 240, 240], offscreen: [240, 50, 230], 'scene-offscreen': [240, 50, 230], 'small-target': [0, 130, 200], 'small-text': [60, 180, 75], 'low-contrast': [128, 0, 0], 'no-name': [170, 110, 40] };
function fillRect(p, x, y, w, h, c) { for (let yy = Math.max(0, y); yy < Math.min(p.height, y + h); yy++) for (let xx = Math.max(0, x); xx < Math.min(p.width, x + w); xx++) p.data.set([c[0], c[1], c[2], 255], (yy * p.width + xx) * 4); }
function drawNumber(p, n, x, y, c, px = 2) {
  const s = String(n), W = (s.length * 4 + 1) * px, H = 7 * px;
  fillRect(p, x, y, W, H, [255, 255, 255]);
  [...s].forEach((d, k) => { const g = DIGITS[d]; for (let r = 0; r < 5; r++) for (let q = 0; q < 3; q++) if (g[r * 3 + q] === '1') fillRect(p, x + (k * 4 + 1 + q) * px, y + (1 + r) * px, px, px, c); });
}
// crop [x,y,w,h] (image px) x scale; marks: parsed audit JSON -> boxes (CSS px * dpr) intersecting the crop.
export function cropWithMarks(png, rect, scale = 2, audit = null) {
  const { png: out, rect: r, scale: s } = cropPng(png, rect, scale);
  const legend = [];
  if (audit) {
    const dpr = audit.viewport?.dpr || 1;
    for (const i of audit.issues || []) {
      const bx = i.box.map(v => v * dpr);
      const x1 = Math.max(r[0], bx[0]), y1 = Math.max(r[1], bx[1]), x2 = Math.min(r[0] + r[2], bx[0] + bx[2]), y2 = Math.min(r[1] + r[3], bx[1] + bx[3]);
      if (!(x2 > x1 && y2 > y1)) continue;
      const c = PALETTE[i.type] || [255, 0, 0];
      const rx = Math.round((x1 - r[0]) * s), ry = Math.round((y1 - r[1]) * s), rw = Math.max(1, Math.round((x2 - x1) * s)), rh = Math.max(1, Math.round((y2 - y1) * s));
      fillRect(out, rx, ry, rw, 2, c); fillRect(out, rx, ry + rh - 2, rw, 2, c); fillRect(out, rx, ry, 2, rh, c); fillRect(out, rx + rw - 2, ry, 2, rh, c);
      drawNumber(out, i.n, rx + 2, ry + 2, c);
      legend.push(`${i.n}: ${i.type} ${i.sel}`);
    }
  }
  return { png: out, rect: r, legend };
}

// ---------- CLI wrappers (called from lc.mjs dispatch) ----------
const parseRect = str => { const v = String(str).split(/[,x\s]+/).map(Number); return v.length === 4 && v.every(Number.isFinite) ? v : null; };
export function cropCli(args, flag) {
  const [img, rs] = args; const rect = parseRect(rs);
  if (!img || !rect) { console.log(`ERROR: ${!img ? 'no image given' : `bad box "${rs ?? ''}": expected four numbers x,y,w,h in image pixels (e.g. 0,0,390,200)`}; usage: lc crop <img> <x,y,w,h> [--scale 2] [--out f.png] [--marks <audit.json>]`); return 1; }
  if (!fs.existsSync(img)) { console.log(`ERROR: image not found: ${img}; give a png path (screenshots are listed in the lc browse / ui-audit output)`); return 1; }
  { const im = readPng(img); if (rect[0] >= im.width || rect[1] >= im.height || rect[0] + rect[2] <= 0 || rect[1] + rect[3] <= 0) { console.log(`ERROR: box ${rect.join(',')} is outside the image (${im.width}x${im.height}): x must be < ${im.width} and y < ${im.height}`); return 1; } }
  const audit = typeof flag('marks') === 'string' ? JSON.parse(fs.readFileSync(flag('marks'), 'utf8')) : null;
  const r = cropWithMarks(readPng(img), rect, +flag('scale', 2) || 2, audit);
  const out = typeof flag('out') === 'string' ? flag('out') : img.replace(/\.png$/i, '') + `-crop-${r.rect.join('-')}.png`;
  writePng(out, r.png);
  console.log(`crop ${r.rect.join(',')} x${flag('scale', 2)} -> ${out} (${r.png.width}x${r.png.height})`);
  for (const l of r.legend) console.log('  ' + l);
  return 0;
}
// Used by `lc look <img> "<q>" --crop x,y,w,h [--marks a.json]`: returns the image path to send to the model.
export function prepareLookImage(img, flag) {
  const rect = typeof flag('crop') === 'string' ? parseRect(flag('crop')) : null;
  if (!rect) return { file: img, note: '' };
  const audit = typeof flag('marks') === 'string' ? JSON.parse(fs.readFileSync(flag('marks'), 'utf8')) : null;
  const r = cropWithMarks(readPng(img), rect, +flag('scale', 2) || 2, audit);
  const file = path.join(path.dirname(img), `.look-crop-${Date.now()}.png`);
  writePng(file, r.png);
  return { file, note: r.legend.length ? `Marked boxes: ${r.legend.join('; ')}. ` : '', temp: true };
}
export async function vdiffCli(args, flag) {
  const repo = typeof flag('repo') === 'string' ? flag('repo') : '.';
  if (typeof flag('accept') === 'string') {
    const png = args[0]; if (!png) { console.log('usage: lc vdiff --accept <name> <png> [--repo .]'); return 1; }
    console.log(`baseline ${flag('accept')} accepted -> ${acceptBaseline(repo, flag('accept'), png)}`); return 0;
  }
  const out = typeof flag('out') === 'string' ? flag('out') : null;
  const threshold = +flag('threshold', 0.1);
  let a, b, label = '';
  if (typeof flag('baseline') === 'string') {
    const name = flag('baseline'); b = args[0]; a = baselinePath(repo, name);
    if (!b) { console.log('usage: lc vdiff --baseline <name> <png> [--repo .]'); return 1; }
    if (!fs.existsSync(a)) { const dir = path.dirname(a); const have = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.png')).map(f => f.replace(/\.png$/, '')) : []; const sim = didYouMean(name, have); console.log(`ERROR: no baseline "${name}"${sim.length ? ' (did you mean ' + sim.map(x => '`' + x + '`').join(', ') + '?)' : have.length ? ' (existing: ' + have.slice(0, 5).join(', ') + ')' : ' (none accepted yet)'}; accept this screenshot as the baseline with: lc vdiff --accept ${name} ${b}`); return 1; }
    label = ` (baseline ${name})`;
  } else {
    [a, b] = args;
    if (!a || !b) { console.log('usage: lc vdiff <a.png> <b.png> [--out diff.png] [--threshold 0.1] | --baseline <name> <png> | --accept <name> <png>'); return 1; }
  }
  const r = await vdiff(a, b, { out: out || (flag('baseline') ? b.replace(/\.png$/i, '') + '-diff.png' : null), threshold });
  console.log(vdiffText(r, label));
  return r.changedPixels === 0 && !r.sizeChanged ? 0 : 1;
}

// lc ui-audit <url> [--viewport 390x844] [--mobile] [--root sel] [--axe] [--wait <text|ms>] [--steps check.json] [--json]
export async function uiAuditCli(args, flag, { root, lookFn = null } = {}) {
  const kit = await import('./testkit.mjs');
  const url = args[0];
  if (!url) { console.log('usage: lc ui-audit <url> [--viewport 390x844] [--mobile] [--root sel] [--axe] [--wait <text|ms>] [--steps check.json] [--json]'); return 1; }
  let steps = [];
  if (typeof flag('steps') === 'string') { const c = JSON.parse(fs.readFileSync(flag('steps'), 'utf8')); steps = c.steps || []; }
  const w = flag('wait');
  if (w !== undefined && w !== true) steps.push(/^\d+$/.test(String(w)) ? { wait: +w } : { waitForText: String(w) });
  steps.push({ audit: { name: 'ui', root: typeof flag('root') === 'string' ? flag('root') : undefined, axe: !!flag('axe'), quiet: true } });
  const outDir = path.join(root, '.lc', 'browser', 'ui-audit-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
  const r = await kit.runBrowserCheck({ name: 'ui-audit', url, viewport: typeof flag('viewport') === 'string' ? flag('viewport') : '1280x720', mobile: !!flag('mobile'), allowConsoleErrors: true, steps }, { outDir, repo: root });
  const a = r.audits[r.audits.length - 1];
  if (!a) { console.log(kit.browserSummary(r)); return 1; }
  if (flag('json')) console.log(fs.readFileSync(a.jsonFile, 'utf8'));
  else console.log(ua.summarize(a.json, { maxLines: 60, axLines: 60 }));
  console.log(`(full: ${a.txtFile}; json: ${a.jsonFile})`);
  const bad = r.steps.filter(s => !s.ok);
  for (const s of bad) console.log(`  step ${s.step} ${s.what} FAILED: ${s.error}`);
  return bad.length ? 1 : 0;
}
