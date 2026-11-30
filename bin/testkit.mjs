// Test toolkit for lc: declarative browser checks (headless Edge/Chrome, localhost-only network), vision questions to
// the local model, compact JUnit/SARIF readers, and a local mock HTTP server for API contract tests.
// Design rule: nothing the local model writes is executed on the host. Browser checks are JSON step lists; any
// expression runs inside the page sandbox only.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- JUnit XML ----------
const attr = (s, n) => { const m = new RegExp(`\\b${n}="([^"]*)"`).exec(s); return m ? m[1] : ''; };
const unxml = s => String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
export function parseJUnit(xml) {
  const cases = [];
  for (const m of String(xml).matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const a = m[1], body = m[2] || '';
    const f = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    const skipped = /<skipped\b/.test(body);
    cases.push({
      name: unxml(attr(a, 'name')), classname: unxml(attr(a, 'classname')), file: attr(a, 'file'), line: attr(a, 'line'),
      time: +attr(a, 'time') || 0, status: f ? f[1] : skipped ? 'skipped' : 'passed',
      message: f ? unxml(attr(f[2], 'message') || (f[3] || '').trim().split('\n')[0]).slice(0, 300) : '',
      detail: f ? unxml(f[3] || '').trim().split('\n').slice(0, 8).join('\n') : '',
    });
  }
  const count = s => cases.filter(c => c.status === s).length;
  return { total: cases.length, passed: count('passed'), failed: count('failure'), errors: count('error'), skipped: count('skipped'), cases };
}
export function junitSummary(r, max = 20) {
  const bad = r.cases.filter(c => c.status === 'failure' || c.status === 'error');
  const lines = [`tests ${r.total}: ${r.passed} passed, ${r.failed} failed, ${r.errors} errors, ${r.skipped} skipped`];
  for (const c of bad.slice(0, max)) lines.push(`  ✖ ${c.classname ? c.classname + ' > ' : ''}${c.name}${c.file ? ` (${c.file}${c.line ? ':' + c.line : ''})` : ''}: ${c.message}`);
  if (bad.length > max) lines.push(`  ... ${bad.length - max} more`);
  return lines.join('\n');
}

// ---------- SARIF (CodeQL, MSVC /analyze, Static Driver Verifier, many linters) ----------
export function parseSarif(json) {
  const doc = typeof json === 'string' ? JSON.parse(json) : json;
  const out = [];
  for (const run of doc.runs || []) {
    const tool = run.tool?.driver?.name || 'tool';
    const rules = new Map((run.tool?.driver?.rules || []).map(r => [r.id, r]));
    for (const r of run.results || []) {
      const loc = r.locations?.[0]?.physicalLocation;
      const rule = rules.get(r.ruleId);
      const level = r.level || rule?.defaultConfiguration?.level || 'warning';
      out.push({ tool, rule: r.ruleId || rule?.id || '?', level, message: String(r.message?.text || rule?.shortDescription?.text || '').split('\n')[0].slice(0, 300),
        file: decodeURIComponent(String(loc?.artifactLocation?.uri || '').replace(/^file:\/\/\/?/, '')), line: loc?.region?.startLine || 0,
        security: +(rule?.properties?.['security-severity'] || 0) });
    }
  }
  return out;
}
const LEVEL_RANK = { error: 0, warning: 1, note: 2, none: 3 };
export function sarifSummary(results, max = 25) {
  const by = results.reduce((m, r) => ((m[r.level] = (m[r.level] || 0) + 1), m), {});
  const sorted = [...results].sort((a, b) => (LEVEL_RANK[a.level] ?? 9) - (LEVEL_RANK[b.level] ?? 9) || b.security - a.security);
  const lines = [`${results.length} finding(s): ${Object.entries(by).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}`];
  for (const r of sorted.slice(0, max)) lines.push(`  [${r.level}${r.security ? ' sec ' + r.security : ''}] ${r.rule} ${r.file}${r.line ? ':' + r.line : ''}: ${r.message}`);
  if (sorted.length > max) lines.push(`  ... ${sorted.length - max} more`);
  return lines.join('\n');
}

// ---------- mock HTTP server (API contract tests) ----------
// spec: { port, routes: [{ method, path ("/api/:id" params ok), status, json | body, headers, delayMs,
//         responses: [ {status, json}, ... ] (served in order, last one repeats) }], default: { status } }
export function startMock(spec, logFile) {
  const routes = (spec.routes || []).map(r => ({ ...r, re: new RegExp('^' + String(r.path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\:(\w+)/g, '(?<$1>[^/]+)').replace(/:(\w+)/g, '(?<$1>[^/]+)') + '/?$'), hits: 0 }));
  const log = e => { if (logFile) fs.appendFileSync(logFile, JSON.stringify(e) + '\n'); };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const route = routes.find(r => (!r.method || r.method.toUpperCase() === req.method) && r.re.test(u.pathname));
      let resp = route ? (route.responses ? route.responses[Math.min(route.hits, route.responses.length - 1)] : route) : (spec.default || { status: 404, json: { error: 'no mock route' } });
      if (route) route.hits++;
      const status = resp.status || 200;
      const payload = resp.json !== undefined ? JSON.stringify(resp.json) : String(resp.body ?? '');
      log({ t: new Date().toISOString(), method: req.method, path: u.pathname, query: u.search, headers: req.headers, body: body.slice(0, 20000), matched: route?.path || null, status });
      setTimeout(() => {
        res.writeHead(status, { 'content-type': resp.json !== undefined ? 'application/json' : 'text/plain', ...(resp.headers || {}) });
        res.end(payload);
      }, resp.delayMs || route?.delayMs || 0);
    });
  });
  return new Promise(resolve => server.listen(spec.port || 0, '127.0.0.1', () => resolve(server)));
}

// ---------- vision (needs the server started with the vision projector) ----------
export async function look(postJson, cfg, imagePath, question) {
  const b64 = fs.readFileSync(imagePath).toString('base64');
  const mime = /\.jpe?g$/i.test(imagePath) ? 'image/jpeg' : 'image/png';
  const j = await postJson(cfg, '/v1/chat/completions', {
    messages: [{ role: 'user', content: [
      { type: 'text', text: `${question}\nAnswer starting with YES or NO, then one or two sentences on what you see that decides it.` },
      { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } }] }],
    max_tokens: 400, temperature: 0.2, chat_template_kwargs: { enable_thinking: false },
  });
  const text = (j.choices?.[0]?.message?.content || '').trim();
  return { text, verdict: /^\W*yes\b/i.test(text) ? 'YES' : /^\W*no\b/i.test(text) ? 'NO' : 'UNCLEAR' };
}

// ---------- browser checks ----------
// A check file is JSON: { name, url, viewport: "1280x720", allowConsoleErrors: false, steps: [ ... ] } with steps
// { goto }, { click }, { clickText }, { type: [selector, text] }, { press }, { waitFor }, { waitForText },
// { expectText }, { expectNoText }, { expectVisible }, { expectEval: "<expression run in the page>", msg },
// { tap: { x, y }, touch: true (default; false = plain mouse click) } real CDP touch events at viewport pixels (Input.dispatchTouchEvent: touchStart/touchEnd, pointer events fire as touch),
// { wait: ms }, { shot: name, baseline: true (compare to <repo>/.lc/qa/baselines/<name>.png, tolerance: percent) },
// { look: "yes/no question about the latest screenshot" },
// { audit: { name, root, axe, minTarget, minFont, max: { overlap: 0, "small-target": 3 } } } (UI measurements, see uiaudit.mjs).
// ---- error helpers (read-only lookups; suggestions only) ----
export const STEP_KEYS = ['goto', 'click', 'clickText', 'type', 'press', 'waitFor', 'waitForText', 'expectText', 'expectNoText', 'expectVisible', 'expectEval', 'tap', 'wait', 'shot', 'look', 'audit'];
// A real touch tap through the DevTools protocol (not a synthetic mouse click): touchStart + touchEnd at viewport pixels.
export function tapPoint(s) {
  const t = s && s.tap;
  if (!t || !Number.isFinite(+t.x) || !Number.isFinite(+t.y)) throw new Error('tap needs numeric viewport pixels: { "tap": { "x": 120, "y": 340 } }');
  return { x: +t.x, y: +t.y, touch: s.touch !== false };
}
export async function cdpTap(page, s) {
  const { x, y, touch } = tapPoint(s);
  if (!touch) { await page.mouse.click(x, y); return `clicked at ${x},${y}`; }
  const cdp = await page.createCDPSession();
  try {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally { try { await cdp.detach(); } catch {} }
  return `tapped (touch) at ${x},${y}`;
}
export function parseViewport(v) {
  const m = /^\s*(\d{2,5})\s*x\s*(\d{2,5})\s*$/i.exec(String(v ?? '1280x720'));
  if (!m) throw new Error('bad viewport "' + v + '": expected <width>x<height> in pixels, e.g. 390x844 (phone) or 1280x720');
  return [+m[1], +m[2]];
}
async function pageHints(page, s) { // similar ids/classes/visible texts for a missing selector or text
  const want = String(s.click || s.waitFor || s.expectVisible || (s.type && s.type[0]) || s.clickText || s.waitForText || s.expectText || '');
  try {
    const cands = await page.evaluate(() => {
      const out = new Set();
      for (const e of [...document.querySelectorAll('[id],[class],button,a,[role=button]')].slice(0, 2000)) {
        if (e.id) out.add('#' + e.id);
        for (const c of String(e.getAttribute('class') || '').split(/\s+/).filter(Boolean)) out.add('.' + c);
        const t = (e.innerText || '').replace(/\s+/g, ' ').trim();
        if (t && t.length <= 40 && /^(BUTTON|A)$/.test(e.tagName) || e.getAttribute('role') === 'button') out.add(t);
      }
      return [...out].filter(Boolean);
    });
    const sg = await import('./suggest.mjs');
    const w = want.replace(/^[#.]/, '');
    const r = sg.didYouMean(w, cands.map(c => c.replace(/^[#.]/, '')), { max: 3 }).map(x => cands.find(c => c.replace(/^[#.]/, '') === x));
    return r.length ? ' (similar on the page: ' + r.map(x => '`' + x + '`').join(', ') + ')' : '';
  } catch { return ''; }
}
const LOCAL = /^(https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/|data:|blob:|about:|file:)/i;
export function browserPath() {
  for (const p of ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge'])
    if (fs.existsSync(p)) return p;
  return null;
}
export async function runBrowserCheck(check, { baseUrl, outDir, lookFn, timeoutMs = 120000, repo = null } = {}) {
  const require = createRequire(path.join(HOME, 'runtime', 'browser', 'package.json'));
  const puppeteer = require('puppeteer-core');
  const exe = browserPath();
  if (!exe) throw new Error('no Edge/Chrome found');
  fs.mkdirSync(outDir, { recursive: true });
  const [w, h] = parseViewport(check.viewport);
  const browser = await puppeteer.launch({ executablePath: exe, headless: true, args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions', `--window-size=${w},${h}`] });
  const res = { name: check.name || 'check', steps: [], console: [], pageErrors: [], failedRequests: [], blocked: [], shots: [], looks: [], audits: [], vdiffs: [] };
  const t0 = Date.now();
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: w, height: h, isMobile: !!check.mobile, hasTouch: !!check.mobile });
    await page.setRequestInterception(true);
    page.on('request', r => { if (LOCAL.test(r.url())) r.continue(); else { res.blocked.push(r.url().slice(0, 200)); r.abort(); } });
    page.on('console', m => { if (['error', 'warn', 'warning'].includes(m.type())) res.console.push(`${m.type()}: ${m.text().slice(0, 300)}`); });
    page.on('pageerror', e => res.pageErrors.push(String(e.message || e).slice(0, 300)));
    page.on('requestfailed', r => { if (LOCAL.test(r.url())) res.failedRequests.push(`${r.url().slice(0, 160)} ${r.failure()?.errorText || ''}`); });
    page.on('response', r => { if (r.status() >= 400) res.failedRequests.push(`${r.status()} ${r.url().slice(0, 160)}`); });
    page.setDefaultTimeout(15000);
    const abs = u => (/^[a-z]+:/i.test(u) ? u : String(baseUrl || check.url || '').replace(/\/$/, '') + '/' + String(u).replace(/^\//, ''));
    let lastShot = null;
    const steps = [{ goto: check.url ? abs(check.url) : abs('/') }, ...(check.steps || [])];
    for (const [i, s] of steps.entries()) {
      if (Date.now() - t0 > timeoutMs) { res.steps.push({ step: i, ok: false, what: 'timeout', error: `check exceeded ${timeoutMs} ms` }); break; }
      const what = JSON.stringify(s).slice(0, 120);
      try {
        if (s.goto) await page.goto(abs(s.goto), { waitUntil: 'networkidle2' });
        else if (s.click) await page.click(s.click);
        else if (s.clickText) await page.locator(`::-p-text(${s.clickText})`).click();
        else if (s.type) await page.type(s.type[0], String(s.type[1]));
        else if (s.tap) await cdpTap(page, s);
        else if (s.press) await page.keyboard.press(s.press);
        else if (s.waitFor) await page.waitForSelector(s.waitFor, { visible: true });
        else if (s.waitForText) await page.waitForFunction(t => document.body && document.body.innerText.includes(t), {}, s.waitForText);
        else if (s.expectText !== undefined) { const ok = await page.evaluate(t => document.body.innerText.includes(t), s.expectText); if (!ok) throw new Error(`text not found: ${s.expectText}`); }
        else if (s.expectNoText !== undefined) { const ok = await page.evaluate(t => !document.body.innerText.includes(t), s.expectNoText); if (!ok) throw new Error(`text present: ${s.expectNoText}`); }
        else if (s.expectVisible) { const el = await page.$(s.expectVisible); if (!el || !(await el.isVisible())) throw new Error(`not visible: ${s.expectVisible}`); }
        else if (s.expectEval) { const v = await page.evaluate(s.expectEval); if (!v) throw new Error(s.msg || `expression false: ${s.expectEval}`); }
        else if (s.wait) await new Promise(r => setTimeout(r, Math.min(+s.wait, 30000)));
        else if (s.shot) {
          const sn = String(s.shot).replace(/[^\w.-]/g, '_'), f = path.join(outDir, `${sn}.png`); await page.screenshot({ path: f }); res.shots.push(f); lastShot = f;
          if (s.baseline) {
            const uq = await import('./uiqa.mjs'); // lazy: pngjs/pixelmatch load only when a baseline is used
            const bp = uq.baselinePath(repo || process.cwd(), s.shot);
            if (!fs.existsSync(bp)) res.vdiffs.push({ name: s.shot, text: `no baseline "${s.shot}"${await baselineHint(uq, repo || process.cwd(), s.shot)}; accept this screenshot as the baseline with: lc vdiff --accept ${s.shot} ${f}` });
            else {
              const d = await uq.vdiff(bp, f, { out: path.join(outDir, `${sn}-diff.png`), threshold: s.threshold ?? 0.1 });
              res.vdiffs.push({ name: s.shot, text: uq.vdiffText(d, ` (baseline ${s.shot})`), pct: d.changedPct });
              if (d.changedPct > (s.tolerance ?? 0) || d.sizeChanged) throw new Error(`screenshot differs from baseline: ${d.changedPct.toFixed(2)}% changed${d.sizeChanged ? ', size changed' : ''}`);
            }
          }
        }
        else if (s.audit) {
          const a = s.audit === true ? {} : s.audit, nm = String(a.name || `audit${res.audits.length + 1}`).replace(/[^\w.-]/g, '_');
          const ua = await import('./uiaudit.mjs');
          const j = await ua.runAudit(page, { root: a.root || 'body', axe: !!a.axe, minTarget: a.minTarget, minFont: a.minFont, maxIssues: a.maxIssues, axTreeLines: a.axTreeLines }, path.join(HOME, 'runtime', 'browser'));
          const jsonFile = path.join(outDir, `audit-${nm}.json`), txtFile = path.join(outDir, `audit-${nm}.txt`);
          fs.writeFileSync(jsonFile, JSON.stringify(j, null, 2)); fs.writeFileSync(txtFile, ua.summarize(j, { maxLines: 200, axLines: 200 }));
          res.audits.push({ name: nm, json: j, jsonFile, txtFile, quiet: !!a.quiet, brief: ua.summarize(j, { maxLines: 25, axLines: 0 }).split('\n').slice(1, 26) });
          const over = Object.entries(a.max || {}).filter(([t, n]) => (t === '*' ? j.total : (j.counts[t] || 0)) > n);
          if (over.length) throw new Error(`audit "${nm}" over limit: ${over.map(([t, n]) => `${t} ${t === '*' ? j.total : j.counts[t]} > ${n} (${j.issues.filter(i => t === '*' || i.type === t).slice(0, 6).map(i => '#' + i.n).join(', ')})`).join(', ')}; the numbered issues are in ${txtFile}; fix them or raise "max" deliberately`);
        }
        else if (s.look) {
          if (!lastShot) { lastShot = path.join(outDir, `look-${i}.png`); await page.screenshot({ path: lastShot }); res.shots.push(lastShot); }
          if (!lookFn) { res.looks.push({ question: s.look, verdict: 'SKIPPED', text: 'vision is off (lc vision on)' }); res.steps.push({ step: i, ok: true, what, note: 'look skipped: vision off' }); continue; }
          const a = await lookFn(lastShot, s.look);
          res.looks.push({ question: s.look, ...a, shot: lastShot });
          if (a.verdict !== 'YES' && !s.soft) throw new Error(`vision: ${a.verdict}: ${a.text.slice(0, 200)}`);
        } else { const keys = Object.keys(s); const sg = await import('./suggest.mjs'); throw new Error('unknown step key' + (keys.length > 1 ? 's' : '') + ' ' + keys.map(k => '"' + k + '"').join(', ') + sg.hint(keys[0] || '', STEP_KEYS) + '; valid steps: ' + STEP_KEYS.join(', ')); }
        res.steps.push({ step: i, ok: true, what });
      } catch (e) {
        let extra = ''; if ((s.click || s.clickText || s.waitFor || s.waitForText || s.type || s.expectVisible || s.expectText) && /timeout|waiting|not found|No element|not visible|text not found|failed to find/i.test(String(e.message))) extra = await pageHints(page, s);
        res.steps.push({ step: i, ok: false, what, error: (String(e.message || e).split('\n')[0].slice(0, 300)) + extra });
        const f = path.join(outDir, `fail-step-${i}.png`);
        try { await page.screenshot({ path: f }); res.shots.push(f); } catch {}
        if (!s.continueOnFail) break;
      }
    }
  } finally { await browser.close(); }
  const consoleErr = res.console.filter(c => c.startsWith('error'));
  res.ok = res.steps.every(s => s.ok) && !res.pageErrors.length && (check.allowConsoleErrors || !consoleErr.length);
  res.seconds = (Date.now() - t0) / 1000;
  return res;
}
async function baselineHint(uq, repo, name) {
  try {
    const dir = path.dirname(uq.baselinePath(repo, 'x')); const have = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.png')).map(f => f.replace(/\.png$/, '')) : [];
    const sg = await import('./suggest.mjs');
    const sim = sg.didYouMean(name, have, { max: 3 });
    return sim.length ? ' (existing baselines that resemble it: ' + sim.join(', ') + ')' : have.length ? ' (existing baselines: ' + have.slice(0, 5).join(', ') + ')' : ' (no baselines accepted yet)';
  } catch { return ''; }
}
export function browserSummary(r) {
  const lines = [`${r.ok ? 'PASS' : 'FAIL'} ${r.name}: ${r.steps.filter(s => s.ok).length}/${r.steps.length} steps, ${r.seconds.toFixed(1)}s`];
  for (const s of r.steps.filter(s => !s.ok)) lines.push(`  ✖ step ${s.step} ${s.what}: ${s.error}`);
  if (r.pageErrors.length) lines.push(`  page errors: ${r.pageErrors.slice(0, 5).join(' | ')}`);
  const ce = r.console.filter(c => c.startsWith('error'));
  if (ce.length) lines.push(`  console errors (${ce.length}): ${ce.slice(0, 5).join(' | ')}`);
  if (r.failedRequests.length) lines.push(`  failed requests: ${r.failedRequests.slice(0, 5).join(' | ')}`);
  if (r.blocked.length) lines.push(`  blocked non-local requests: ${r.blocked.length}`);
  for (const a of r.audits || []) if (!a.quiet) lines.push(`  audit ${a.name}: ${a.json.total ? a.json.total + ' issue(s): ' + Object.entries(a.json.counts).map(([k, n]) => k + ' ' + n).join(', ') : 'no issues'}`, ...a.brief.map(l => '    ' + l), `    (full: ${a.txtFile})`);
  for (const v of r.vdiffs || []) lines.push('  ' + v.text.split('\n').join('\n  '));
  for (const l of r.looks) lines.push(`  look ${l.verdict}: ${l.question} -> ${String(l.text || '').slice(0, 160)}`);
  if (r.shots.length) lines.push(`  screenshots: ${r.shots.map(f => path.basename(f)).join(', ')} (in ${path.dirname(r.shots[0])})`);
  return lines.join('\n');
}
