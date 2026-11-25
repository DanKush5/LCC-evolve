// UI audit: measurements instead of "look at the screenshot". AUDIT_SRC is a self-contained async function (source
// string) that runs INSIDE the page (puppeteer evaluate) and returns JSON: layout/size/contrast/name defects, an
// accessibility-style text tree, optional canvas scene items (window.__qa.scene()) and optional axe-core violations.
// summarize() turns that JSON into the compact text a small model reads. Self-contained (no lc imports): this file is
// copied into lc VMs next to browsertools.mjs.
import fs from 'node:fs';
import path from 'node:path';

async function auditInPage(opts) {
  const o = Object.assign({ root: 'body', minTarget: 40, minFont: 11, maxIssues: 80, axe: false, axTreeLines: 120, axeSrc: '' }, opts || {});
  // Mobile emulation grows innerWidth when content is wider than the device (zoomed-out page): use the layout width.
  const cw = document.documentElement.clientWidth, zoomOut = window.innerWidth > cw + 40;
  const vw = zoomOut ? cw : window.innerWidth, vh = zoomOut ? Math.round(window.innerHeight * cw / window.innerWidth) : window.innerHeight;
  const issues = [];
  const add = (type, el, box, detail, text) => {
    issues.push({ type, sel: typeof el === 'string' ? el : sel(el), text: String(text !== undefined ? text : el ? (el.innerText || el.value || el.getAttribute?.('aria-label') || '') : '').replace(/\s+/g, ' ').trim().slice(0, 40), box: box.map(v => Math.round(v)), detail: detail || '' });
  };
  const rootEl = document.querySelector(o.root) || document.body;
  const rootMissing = !document.querySelector(o.root);
  let rootSuggest = [];
  if (rootMissing) { // read-only lookup: ids/classes on the page that resemble the selector
    const want = String(o.root).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
    const seen = new Map();
    for (const e of [...document.querySelectorAll('[id],[class]')].slice(0, 3000)) {
      if (e.id) seen.set('#' + e.id, 1);
      for (const c of String(e.getAttribute('class') || '').split(/\s+/).filter(Boolean)) seen.set('.' + c, 1);
    }
    const sc = k => { const kl = k.toLowerCase(); let n = 0; for (const w of want) if (kl.includes(w) || (w.length > 3 && w.includes(kl.slice(1)))) n += 2; for (const w of want) for (const p of kl.slice(1).split(/[^a-z0-9]+/)) if (p && p.length > 2 && (p.startsWith(w.slice(0, 3)) || w.startsWith(p.slice(0, 3)))) n++; return n; };
    rootSuggest = [...seen.keys()].map(k => [k, sc(k)]).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 3).map(x => x[0]);
  }

  // ---- helpers ----
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'TITLE', 'BR', 'WBR']);
  const csCache = new Map();
  const cs = el => { let c = csCache.get(el); if (!c) { c = getComputedStyle(el); csCache.set(el, c); } return c; };
  const rectOf = el => el.getBoundingClientRect();
  const visible = el => {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true })) return false;
    const c = cs(el);
    if (c.display === 'none' || c.visibility === 'hidden' || c.visibility === 'collapse' || parseFloat(c.opacity) === 0) return false;
    const r = rectOf(el);
    if (!(r.width > 0 && r.height > 0)) return false;
    if (r.width <= 1 && r.height <= 1) return false; // sr-only pattern
    return true;
  };
  function sel(el) {
    if (!el || !el.tagName) return '?';
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && document.querySelectorAll('#' + el.id).length === 1) return '#' + el.id;
    const parts = [];
    let n = el;
    for (let i = 0; n && n.nodeType === 1 && i < 4; i++, n = n.parentElement) {
      if (n === document.body && i > 0) break;
      if (n.id && /^[A-Za-z][\w-]*$/.test(n.id)) { parts.unshift('#' + n.id); break; }
      let s = n.tagName.toLowerCase();
      const cls = (typeof n.className === 'string' ? n.className : '').split(/\s+/).filter(c => /^[A-Za-z_][\w-]{0,24}$/.test(c)).slice(0, 2);
      if (cls.length) s += '.' + cls.join('.');
      const same = n.parentElement ? [...n.parentElement.children].filter(c => c.tagName === n.tagName) : [];
      if (same.length > 1) s += `:nth-of-type(${same.indexOf(n) + 1})`;
      parts.unshift(s);
    }
    return parts.join(' > ').slice(0, 90);
  }
  const INTERACTIVE_ROLES = /^(button|link|checkbox|radio|switch|tab|menuitem|menuitemcheckbox|menuitemradio|option|slider|spinbutton|textbox|searchbox|combobox|treeitem)$/;
  const interactive = el => {
    const t = el.tagName;
    if (t === 'BUTTON' || t === 'SELECT' || t === 'TEXTAREA' || t === 'SUMMARY') return true;
    if (t === 'A') return el.hasAttribute('href');
    if (t === 'INPUT') return el.type !== 'hidden';
    if (INTERACTIVE_ROLES.test(el.getAttribute('role') || '')) return true;
    if (el.hasAttribute('onclick') || typeof el.onclick === 'function') return true;
    const ti = el.getAttribute('tabindex');
    return ti !== null && parseInt(ti, 10) >= 0 && t !== 'BODY' && t !== 'HTML';
  };
  const directText = el => [...el.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim());
  const textRects = el => {
    const out = [];
    for (const n of el.childNodes) {
      if (n.nodeType !== 3 || !n.nodeValue.trim()) continue;
      const r = document.createRange(); r.selectNodeContents(n);
      for (const q of r.getClientRects()) if (q.width > 1 && q.height > 1) out.push([q.left, q.top, q.width, q.height]);
    }
    return out;
  };
  const scrollable = el => {
    for (let n = el.parentElement; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      const c = cs(n);
      if (/(auto|scroll)/.test(c.overflowX + c.overflowY) && (n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1)) return true;
    }
    return false;
  };
  const fixedLike = el => { for (let n = el; n && n !== document.documentElement; n = n.parentElement) { if (cs(n).position === 'fixed') return true; } return false; };
  // nearest positioned (fixed/absolute) layer of an element and its z-index
  const layer = el => {
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const p = cs(n).position;
      if (p === 'fixed' || p === 'absolute') { const z = parseInt(cs(n).zIndex, 10); return { pos: p, z: isNaN(z) ? 0 : z, el: n }; }
    }
    return { pos: 'static', z: 0, el: null };
  };
  const inter = (a, b) => {
    const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
    return x2 > x1 && y2 > y1 ? [x1, y1, x2 - x1, y2 - y1] : null;
  };
  const area = b => b[2] * b[3];
  const boxOf = el => { const r = rectOf(el); return [r.left, r.top, r.width, r.height]; };

  // ---- accessible name ----
  const textName = node => {
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeType !== 1 || SKIP.has(node.tagName)) return '';
    if (node.getAttribute('aria-hidden') === 'true') return '';
    const c = cs(node);
    if (c.display === 'none' || c.visibility === 'hidden') return '';
    const al = node.getAttribute('aria-label'); if (al && al.trim()) return ' ' + al.trim() + ' ';
    if (node.tagName === 'IMG') return node.getAttribute('alt') || '';
    if (node.tagName === 'svg' || node.tagName === 'SVG') { const t = node.querySelector(':scope > title'); return t ? t.textContent : ''; }
    let s = '';
    for (const ch of node.childNodes) s += textName(ch);
    return s;
  };
  const accName = el => {
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\s+/).map(id => { const e = document.getElementById(id); return e ? textName(e) : ''; }).join(' ').replace(/\s+/g, ' ').trim(); if (t) return t; }
    const al = el.getAttribute('aria-label'); if (al && al.trim()) return al.trim();
    const tag = el.tagName;
    if (el.labels && el.labels.length) { const t = [...el.labels].map(l => textName(l)).join(' ').replace(/\s+/g, ' ').trim(); if (t) return t; }
    if (tag === 'INPUT' && /^(button|submit|reset)$/.test(el.type) && el.value) return el.value;
    if (tag === 'INPUT' && el.type === 'image') return el.getAttribute('alt') || '';
    if (tag === 'IMG' || tag === 'AREA') { const a = el.getAttribute('alt'); if (a) return a.trim(); }
    if (tag === 'svg') { const t = el.querySelector(':scope > title'); if (t && t.textContent.trim()) return t.textContent.trim(); }
    const own = (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') ? '' : [...el.childNodes].map(textName).join('').replace(/\s+/g, ' ').trim();
    if (own) return own;
    const ti = el.getAttribute('title'); if (ti && ti.trim()) return ti.trim();
    const ph = el.getAttribute('placeholder'); if (ph && ph.trim()) return ph.trim();
    return '';
  };

  // ---- colour ----
  const cvs = document.createElement('canvas'); cvs.width = cvs.height = 1;
  const g2 = cvs.getContext('2d', { willReadFrequently: true });
  const colCache = new Map();
  const parseCol = str => {
    if (colCache.has(str)) return colCache.get(str);
    let v = null;
    try { g2.clearRect(0, 0, 1, 1); g2.fillStyle = '#000'; g2.fillStyle = str; g2.fillRect(0, 0, 1, 1); const d = g2.getImageData(0, 0, 1, 1).data; v = [d[0], d[1], d[2], d[3] / 255]; } catch { v = null; }
    colCache.set(str, v); return v;
  };
  const blend = (fg, bg) => [0, 1, 2].map(i => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat([1]);
  const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const hex = c => '#' + c.slice(0, 3).map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
  // effective background: nearest opaque colour layer; null = unknown (image / gradient on the way)
  const bgOf = el => {
    const layers = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const c = cs(n);
      if (c.backgroundImage && c.backgroundImage !== 'none') return null;
      const col = parseCol(c.backgroundColor);
      if (!col) return null;
      if (col[3] > 0) { layers.push(col); if (col[3] >= 1) break; }
    }
    let base = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) base = blend(layers[i], base);
    return base;
  };
  const opacityOf = el => { let v = 1; for (let n = el; n && n.nodeType === 1; n = n.parentElement) v *= parseFloat(cs(n).opacity); return v; };

  // ---- gather ----
  let all = [...rootEl.querySelectorAll('*')].filter(e => !SKIP.has(e.tagName));
  if (!SKIP.has(rootEl.tagName)) all.unshift(rootEl);
  all = all.filter(e => !(e.closest && e.closest('svg') && e.tagName.toLowerCase() !== 'svg' && !e.hasAttribute('role')));
  const vis = all.filter(visible);
  const inter_ = new Set(vis.filter(interactive));

  // page-level horizontal overflow
  const de = document.documentElement;
  if (de.scrollWidth > vw + 1 && cs(de).overflowX !== 'hidden' && cs(document.body).overflowX !== 'hidden') add('overflow-x', 'html', [0, 0, de.scrollWidth, vh], `page is ${de.scrollWidth}px wide, viewport ${vw}px`, '');

  const reported = new Set(); // elements already reported as clipped-text (skip overflow-x for them)

  // ---- per-element checks ----
  for (const el of vis) {
    const c = cs(el), box = boxOf(el), isI = inter_.has(el), hasText = directText(el);

    // clipped-text
    if (hasText) {
      const clampV = c.webkitLineClamp && c.webkitLineClamp !== 'none';
      const hid = /(hidden|clip)/;
      if (clampV ? el.scrollHeight > el.clientHeight + 1
        : ((hid.test(c.overflowX) && el.scrollWidth > el.clientWidth + 1) || (hid.test(c.overflowY) && el.scrollHeight > el.clientHeight + 1))) {
        add('clipped-text', el, box, `${clampV ? 'line-clamped' : 'text cut'}: content ${el.scrollWidth}x${el.scrollHeight}, visible ${el.clientWidth}x${el.clientHeight}`);
        reported.add(el);
      }
    }
    // overflow-x (content spilling or cut)
    if (!reported.has(el) && el !== de && el !== document.body && /(visible|hidden)/.test(c.overflowX) && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && el.tagName.toLowerCase() !== 'svg' && c.display !== 'inline') {
      // content that is visible overflow but inside an ancestor that scrolls is fine: handled by that ancestor's own scroll
      add('overflow-x', el, box, `content ${el.scrollWidth}px wide in ${el.clientWidth}px box (overflow ${c.overflowX})`);
    }
    // small-text
    if (hasText) {
      const fs = parseFloat(c.fontSize);
      if (fs < o.minFont) add('small-text', el, box, `font ${fs}px < ${o.minFont}px`, [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.nodeValue).join(' '));
      // low-contrast
      if (!(el.disabled || el.getAttribute('aria-disabled') === 'true') && c.webkitTextFillColor !== 'rgba(0, 0, 0, 0)' && !/text/.test(c.backgroundClip || '')) {
        const fg = parseCol(c.color), bg = bgOf(el);
        if (fg && fg[3] > 0 && bg) {
          const eff = blend([fg[0], fg[1], fg[2], fg[3] * opacityOf(el)], bg);
          const L1 = lum(eff), L2 = lum(bg), ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
          const big = fs >= 24 || (fs >= 18.66 && parseInt(c.fontWeight, 10) >= 700);
          const need = big ? 3 : 4.5;
          if (ratio < need) add('low-contrast', el, box, `ratio ${ratio.toFixed(2)} < ${need} (text ${hex(eff)} on ${hex(bg)})`, [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.nodeValue).join(' '));
        }
      }
    }
    if (!isI) continue;
    // small-target
    {
      let r = box, skip = false;
      if (el.tagName === 'A' && c.display === 'inline') { // inline link inside running text: exempt
        const p = el.parentElement;
        if (p && [...p.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim())) skip = true;
      }
      if (el.tagName === 'INPUT' && /^(checkbox|radio)$/.test(el.type)) { const l = el.closest('label'); if (l) { const lb = boxOf(l); if (lb[2] >= o.minTarget && lb[3] >= o.minTarget) skip = true; } }
      if (!skip && (r[2] < o.minTarget || r[3] < o.minTarget)) add('small-target', el, box, `${Math.round(r[2])}x${Math.round(r[3])} < ${o.minTarget}x${o.minTarget}`);
    }
    // no-name
    if (!accName(el)) add('no-name', el, box, `${el.tagName.toLowerCase()} has no text, aria-label, title or alt`, '');
    // offscreen
    {
      const [x, y, w, h] = box;
      const touches = x < vw && x + w > 0 && y < vh && y + h > 0;
      if (touches && !scrollable(el)) {
        const fixed = fixedLike(el);
        const side = x < -1 || x + w > vw + 1;
        const vert = fixed ? (y < -1 || y + h > vh + 1) : y < -1;
        if (side || vert) add('offscreen', el, box, `partly outside ${vw}x${vh} viewport${fixed ? ' (fixed)' : ''}`);
      }
    }
  }

  // ---- covered: click point hits something else ----
  const coveredEls = new Set();
  for (const el of inter_) {
    if (cs(el).pointerEvents === 'none') continue;
    const [x, y, w, h] = boxOf(el);
    const cx = x + w / 2, cy = y + h / 2;
    if (cx < 0 || cy < 0 || cx >= vw || cy >= vh) continue;
    // centre clipped away by a scrolling/hidden ancestor: not a cover problem
    let clipped = false;
    for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
      if (/(auto|scroll|hidden|clip)/.test(cs(n).overflowX + cs(n).overflowY)) { const b = boxOf(n); if (cx < b[0] || cx > b[0] + b[2] || cy < b[1] || cy > b[1] + b[3]) { clipped = true; break; } }
    }
    if (clipped) continue;
    const hit = document.elementFromPoint(cx, cy);
    if (!hit || hit === el || el.contains(hit) || hit.contains(el)) continue;
    if (el.labels && [...el.labels].some(l => l === hit || l.contains(hit))) continue;
    coveredEls.add(el);
    add('covered', el, [x, y, w, h], `click centre hits ${sel(hit)} "${(hit.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 20)}"`);
  }

  // ---- overlap ----
  {
    const ents = [];
    for (const el of vis) {
      const isI = inter_.has(el);
      let rects;
      if (isI) rects = [boxOf(el)];
      else if (directText(el)) rects = textRects(el);
      else continue;
      if (rects.length) ents.push({ el, rects, isI, ly: layer(el) });
    }
    const list = ents.slice(0, 700);
    const seen = new Set();
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      let best = null;
      for (const ra of a.rects) for (const rb of b.rects) {
        const it = inter(ra, rb);
        if (it && area(it) > 0.2 * Math.min(area(ra), area(rb)) && (!best || area(it) > area(best.it))) best = { it, ra, rb };
      }
      if (!best) continue;
      // deliberate stack: one lives in a higher fixed/absolute layer (popup over content)
      const over = a.ly.z > b.ly.z && a.ly.pos !== 'static' ? [a, b] : b.ly.z > a.ly.z && b.ly.pos !== 'static' ? [b, a] : null;
      if (over && over[0].ly.el !== over[1].ly.el) {
        const under = over[1];
        if (under.isI && !coveredEls.has(under.el) && area(best.it) >= 0.9 * area(under.rects[0])) {
          coveredEls.add(under.el);
          add('covered', under.el, boxOf(under.el), `fully covered by ${sel(over[0].el)}`);
        }
        continue;
      }
      const key = i + ':' + j; if (seen.has(key)) continue; seen.add(key);
      const t = e => (e.el.innerText || e.el.value || '').replace(/\s+/g, ' ').trim().slice(0, 20);
      add('overlap', a.el, best.it, `${Math.round(100 * area(best.it) / Math.min(area(best.ra), area(best.rb)))}% of smaller, with ${sel(b.el)} "${t(b)}"`);
    }
  }

  // ---- canvas / game scene hook ----
  let scene = null;
  if (window.__qa && typeof window.__qa.scene === 'function') {
    try {
      scene = (window.__qa.scene() || []).slice(0, 500).map(s => ({ id: String(s.id ?? ''), label: String(s.label ?? '').slice(0, 40), x: +s.x, y: +s.y, w: +s.w, h: +s.h, kind: String(s.kind ?? '') }));
      const items = scene.filter(s => s.w > 0 && s.h > 0);
      const bx = s => [s.x, s.y, s.w, s.h];
      for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
        const it = inter(bx(items[i]), bx(items[j]));
        if (it && area(it) > 0.2 * Math.min(area(bx(items[i])), area(bx(items[j])))) add('scene-overlap', 'scene:' + items[i].id, it, `with scene:${items[j].id} "${items[j].label}"`, items[i].label);
      }
      for (const s of items) {
        const touches = s.x < vw && s.x + s.w > 0 && s.y < vh && s.y + s.h > 0;
        if (touches && (s.x < -1 || s.y < -1 || s.x + s.w > vw + 1 || s.y + s.h > vh + 1)) add('scene-offscreen', 'scene:' + s.id, bx(s), `partly outside ${vw}x${vh} viewport`, s.label);
      }
    } catch (e) { scene = [{ id: 'error', label: String(e.message || e).slice(0, 80), x: 0, y: 0, w: 0, h: 0, kind: 'error' }]; }
  }

  // ---- accessibility-style tree ----
  const axLines = [];
  let axTotal = 0;
  {
    const ROLE = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading', IMG: 'img', UL: 'list', OL: 'list', LI: 'listitem', NAV: 'navigation', MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo', ASIDE: 'complementary', DIALOG: 'dialog', TABLE: 'table', TR: 'row', TD: 'cell', TH: 'columnheader', FORM: 'form', CANVAS: 'canvas', PROGRESS: 'progressbar', SUMMARY: 'button' };
    const INPUT = { checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox', button: 'button', submit: 'button', reset: 'button', image: 'button' };
    const roleOf = el => {
      const r = (el.getAttribute('role') || '').split(/\s+/)[0]; if (r) return r;
      if (el.tagName === 'A') return el.hasAttribute('href') ? 'link' : '';
      if (el.tagName === 'INPUT') return el.type === 'hidden' ? '' : (INPUT[el.type] || 'textbox');
      if (el.tagName === 'SECTION') return (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) ? 'region' : '';
      return ROLE[el.tagName] || '';
    };
    const NAME_FROM_CONTENT = /^(button|link|heading|checkbox|radio|tab|menuitem|option|switch|cell|columnheader|listitem|treeitem|img|row)$/;
    const walk = (el, depth) => {
      if (SKIP.has(el.tagName) || (el.tagName === 'svg' ? false : false)) return;
      if (el.getAttribute('aria-hidden') === 'true') return;
      if (!visible(el) && !(el.tagName === 'svg' || el.closest('svg'))) { const c = cs(el); if (c.display === 'none' || c.visibility === 'hidden') return; if (!rectOf(el).width && !el.children.length) return; }
      const role = roleOf(el);
      let name = '';
      if (role) {
        const explicit = accName(el);
        name = (NAME_FROM_CONTENT.test(role) || /^(textbox|searchbox|combobox|slider|spinbutton)$/.test(role)) ? explicit
          : (el.getAttribute('aria-label') || (el.getAttribute('aria-labelledby') ? explicit : '') || (role === 'dialog' ? ((el.querySelector('h1,h2,h3') || {}).textContent || '').trim() : ''));
      } else if (el.getAttribute('aria-label')) name = el.getAttribute('aria-label');
      let next = depth;
      if (role || name) {
        axTotal++;
        if (axLines.length < o.axTreeLines) {
          const st = [];
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') st.push('disabled');
          if (el.checked || el.getAttribute('aria-checked') === 'true') st.push('checked');
          if (el.getAttribute('aria-expanded')) st.push(el.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'collapsed');
          if (el.getAttribute('aria-selected') === 'true') st.push('selected');
          if (el.getAttribute('aria-pressed') === 'true') st.push('pressed');
          if (el.required) st.push('required');
          if (el.getAttribute('aria-current')) st.push('current');
          const val = (el.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|reset|image)$/.test(el.type)) || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
            ? (el.tagName === 'SELECT' ? (el.selectedOptions[0] || {}).textContent : el.value) : null;
          const lvl = /^H[1-6]$/.test(el.tagName) ? ` L${el.tagName[1]}` : '';
          axLines.push('  '.repeat(depth) + (role || 'group') + lvl + (name ? ` "${String(name).replace(/\s+/g, ' ').trim().slice(0, 50)}"` : '') + (val ? ` value="${String(val).slice(0, 30)}"` : '') + (st.length ? ` [${st.join(', ')}]` : ''));
        }
        next = depth + 1;
      }
      // static text of role-less containers
      if (!role && !name) { /* text shown below */ }
      if (!(role && NAME_FROM_CONTENT.test(role) && role !== 'listitem' && role !== 'row' && role !== 'cell')) {
        for (const n of el.childNodes) {
          if (n.nodeType === 3) {
            const t = n.nodeValue.replace(/\s+/g, ' ').trim();
            if (t && !(role && name && name.includes(t))) { axTotal++; if (axLines.length < o.axTreeLines) axLines.push('  '.repeat(next) + `text "${t.slice(0, 50)}"`); }
          } else if (n.nodeType === 1) walk(n, next);
        }
      }
    };
    walk(rootEl, 0);
    if (axTotal > axLines.length) axLines.push(`... ${axTotal - axLines.length} more nodes`);
  }

  // ---- axe-core (optional; host injects the source) ----
  let axe = null;
  if (o.axe) {
    try {
      if (!window.axe && o.axeSrc) (0, eval)(o.axeSrc);
      if (window.axe) {
        const r = await window.axe.run(rootEl, { resultTypes: ['violations'] });
        axe = r.violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.slice(0, 4).map(nd => (nd.target || []).join(' ').slice(0, 80)), help: v.help }));
      } else axe = [{ id: 'axe-unavailable', impact: 'none', nodes: [], help: 'axe-core source not available' }];
    } catch (e) { axe = [{ id: 'axe-error', impact: 'none', nodes: [], help: String(e.message || e).slice(0, 120) }]; }
  }

  // ---- finalize: counts over everything, list capped by priority ----
  const counts = {};
  for (const i of issues) counts[i.type] = (counts[i.type] || 0) + 1;
  const PRI = ['covered', 'overlap', 'scene-overlap', 'overflow-x', 'clipped-text', 'offscreen', 'scene-offscreen', 'no-name', 'small-target', 'low-contrast', 'small-text'];
  const rank = t => { const k = PRI.indexOf(t); return k < 0 ? 99 : k; };
  const sorted = issues.map((v, k) => [v, k]).sort((a, b) => rank(a[0].type) - rank(b[0].type) || a[1] - b[1]).map(x => x[0]).slice(0, o.maxIssues);
  sorted.forEach((v, k) => { v.n = k + 1; });
  return { viewport: { w: vw, h: vh, dpr: window.devicePixelRatio || 1, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) }, url: location.href, rootMissing, rootSuggest, issues: sorted.map(v => ({ n: v.n, type: v.type, sel: v.sel, text: v.text, box: v.box, detail: v.detail })), counts, total: issues.length, axTree: axLines.join('\n'), scene, axe };
}

export const AUDIT_SRC = auditInPage.toString();

// axe-core source for injection (host side): <moduleDir>/node_modules/axe-core/axe.min.js
export function axeSource(moduleDir) {
  try { return fs.readFileSync(path.join(moduleDir, 'node_modules', 'axe-core', 'axe.min.js'), 'utf8'); } catch { return ''; }
}

// Run the audit in a puppeteer page. opts as documented above; moduleDir is the folder holding node_modules.
export async function runAudit(page, opts = {}, moduleDir) {
  const o = { ...opts };
  if (o.axe) {
    o.axeSrc = axeSource(moduleDir);
    if (o.axeSrc) { try { await page.evaluate(o.axeSrc); o.axeSrc = ''; } catch { /* page-side eval fallback */ } }
  }
  return page.evaluate(`(${AUDIT_SRC})(${JSON.stringify(o)})`);
}

// Compact text for the model: header, numbered issues (capped), accessibility tree (capped), scene, axe.
export function summarize(j, { maxLines = 60, axLines = 60 } = {}) {
  const v = j.viewport || {};
  const cnt = Object.entries(j.counts || {}).map(([k, n]) => `${k} ${n}`).join(', ');
  const total = j.total ?? (j.issues || []).length;
  const out = [`UI audit ${j.url || ''} viewport ${v.w}x${v.h}@${v.dpr}${v.scrollY ? ` scrollY ${v.scrollY}` : ''}: ${total ? `${total} issue(s): ${cnt}` : 'no issues'}${j.rootMissing ? ` (root selector not found, audited body instead${(j.rootSuggest || []).length ? `; did you mean ${j.rootSuggest.map(x => '`' + x + '`').join(', ')}?` : '; no similar id or class on the page'})` : ''}`];
  const shown = (j.issues || []).slice(0, maxLines);
  for (const i of shown) out.push(`#${i.n} ${i.type} ${i.sel}${i.text ? ` "${i.text}"` : ''} [${i.box.join(',')}]${i.detail ? ' ' + i.detail : ''}`);
  if (total > shown.length) out.push(`... ${total - shown.length} more issue(s) not listed (counts above)`);
  if (j.scene) out.push(`scene: ${j.scene.length} item(s)${j.scene.length ? ': ' + j.scene.slice(0, 12).map(s => `${s.id}${s.label ? ' "' + s.label + '"' : ''} [${[s.x, s.y, s.w, s.h].map(Math.round).join(',')}]`).join('; ') : ''}`);
  if (j.axe) out.push(j.axe.length ? `axe: ${j.axe.length} violation(s)` : 'axe: no violations', ...j.axe.slice(0, 15).map(a => `  ${a.id}(${a.impact}) ${a.nodes.slice(0, 2).join(' | ')}: ${a.help}`));
  if (j.axTree) { const L = j.axTree.split('\n'); out.push('accessibility tree:', ...L.slice(0, axLines)); if (L.length > axLines) out.push(`... ${L.length - axLines} more tree lines`); }
  return out.join('\n');
}
