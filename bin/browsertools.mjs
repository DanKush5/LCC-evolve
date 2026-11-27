// Interactive browser tools for the local model (role: browsertest).
// The model drives ONE headless Chrome/Edge page through tool calls (navigate, click, type, read, screenshot,
// evaluate in the page). Nothing the model writes runs on the host: every action is a fixed puppeteer call and
// `browser_eval` runs inside the page's own renderer sandbox.
// Containment, in layers:
//  1. Origin allow-list: only the task's `url:` origin (http on localhost/127.0.0.1/[::1], one port) plus
//     data:/blob:/about:. Every other request (other ports, other hosts, file:) is aborted by request interception,
//     service workers are bypassed so they cannot hide requests, popups are closed.
//  2. Network layer: all traffic except the allowed host:port goes to a dead proxy (127.0.0.1:9), DNS resolves
//     nothing but localhost, WebRTC may not use non-proxied UDP. This also covers WebSockets, which request
//     interception does not see.
//  3. Throwaway profile (deleted at close), downloads denied, extensions/sync/background networking off, Chrome's
//     own sandbox left on (never --no-sandbox).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as ua from './uiaudit.mjs'; // copied next to this file in the VM kit

// Self-contained (no lc imports): this file is copied into lc VMs, where vm/guest/drive.mjs runs it next to its own
// node_modules. The model's browser runs ONLY there; lc never launches it on the host for the model.
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BROWSER_DEFAULTS = { maxToolCalls: 120, maxOutputChars: 6000, actionTimeoutMs: 15000, viewport: '1280x720' };
const SAFE_SCHEMES = /^(data:|blob:|about:)/i;

// The only origins a model-driven browser may load. Returns { origin, hostPort } or throws.
export function parseOrigin(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { throw new Error(`browsertest needs "url: http://localhost:<port>" (got ${url || 'nothing'})`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`browsertest url must be http(s) on localhost (got ${u.protocol})`);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) throw new Error(`browsertest url must be on localhost/127.0.0.1 (got ${u.hostname})`);
  if (!u.port) throw new Error('browsertest url needs an explicit port, e.g. http://localhost:4173');
  return { origin: u.origin, hostPort: `${u.hostname}:${u.port}` };
}
// May the page load this URL? Exactly the allowed origin, or an inert scheme.
export function allowedUrl(url, origin) {
  if (SAFE_SCHEMES.test(url)) return true;
  try { return new URL(url).origin === origin; } catch { return false; }
}
export function launchArgs(hostPort, [w, h]) {
  return [
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-background-networking',
    '--disable-component-update', '--disable-domain-reliability', '--no-pings', '--disable-client-side-phishing-detection',
    '--dns-prefetch-disable', '--disable-features=NetworkPrediction,OptimizationHints,MediaRouter,DialMediaRouteProvider,AutofillServerCommunication,Translate,CertificateTransparencyComponentUpdater',
    '--proxy-server=http://127.0.0.1:9', `--proxy-bypass-list=<-loopback>;${hostPort}`,
    // Chrome applies these rules to IP literals too, so loopback addresses must be excluded explicitly.
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-gpu',
    `--window-size=${w},${h}`,
  ];
}

const fn = (name, description, properties = {}, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const S = { type: 'string' }, I = { type: 'integer' }, N = { type: 'number' }, B = { type: 'boolean' };

export function makeBrowserTools({ url, outDir, lookFn = null, opts = {}, launch = null }) {
  const o = { ...BROWSER_DEFAULTS, ...opts };
  const { origin, hostPort } = parseOrigin(url);
  const st = { calls: 0, log: [], blocked: [], console: [], shots: [] };
  let browser = null, page = null, profile = null, shotN = 0, auditN = 0;
  const cap = (t, n = o.maxOutputChars) => (t.length > n ? t.slice(0, n) + `\n... [${t.length - n} chars cut]` : t);
  const abs = u => { const s = String(u || '/'); return /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : origin + '/' + s.replace(/^\//, ''); };
  const timed = (p, ms = o.actionTimeoutMs) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms} ms`)), ms))]);

  async function guardPage(p) {
    await p.setBypassServiceWorker(true);
    await p.setRequestInterception(true);
    p.on('request', r => {
      if (allowedUrl(r.url(), origin)) return r.continue();
      if (st.blocked.length < 200) st.blocked.push(r.url().slice(0, 160));
      r.abort('blockedbyclient');
    });
  }
  async function ensure() {
    if (page) return page;
    const puppeteer = (launch ? null : createRequire(path.join(o.moduleDir || path.join(HERE, '..', 'runtime', 'browser'), 'package.json'))('puppeteer-core'));
    const exe = o.executablePath;
    if (!launch && !(exe && fs.existsSync(exe))) throw new Error(`browser not found: ${exe || '(no executablePath)'}`);
    const vp = String(o.viewport).split('x').map(Number);
    fs.mkdirSync(outDir, { recursive: true });
    profile = fs.mkdtempSync(path.join(outDir, 'profile-'));
    const lo = { executablePath: exe, headless: true, userDataDir: profile, args: launchArgs(hostPort, vp) };
    browser = await (launch ? launch(lo) : puppeteer.launch(lo));
    // Popups / new tabs would escape the per-page interception: close them (the proxy layer still blocks them).
    browser.on('targetcreated', async t => { if (t.type() === 'page') { const p = await t.page().catch(() => null); if (p && p !== page) await p.close().catch(() => {}); } });
    const cdp = await browser.target().createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {});
    page = (await browser.pages())[0] || await browser.newPage();
    await page.setViewport({ width: vp[0], height: vp[1] });
    await guardPage(page);
    page.on('console', m => { if (['error', 'warn', 'warning'].includes(m.type()) && st.console.length < 300) st.console.push(`${m.type()}: ${m.text().slice(0, 300)}`); });
    page.on('pageerror', e => { if (st.console.length < 300) st.console.push(`pageerror: ${String(e.message || e).slice(0, 300)}`); });
    page.setDefaultTimeout(o.actionTimeoutMs);
    return page;
  }

  const defs = [
    fn('browser_goto', `Open a page of the app under test (path like "/" or "/?seed=3", or a full URL on ${origin}). Other sites are blocked.`, { path: S }, ['path']),
    fn('browser_click', 'Click an element by CSS selector, or by its visible text.', { selector: S, text: S }),
    fn('browser_click_xy', 'Click at viewport pixel coordinates (use for canvas content). Set tap=true for a touch tap.', { x: N, y: N, tap: B }, ['x', 'y']),
    fn('browser_drag', 'Press at (x1,y1), move to (x2,y2), release (e.g. pan a canvas map).', { x1: N, y1: N, x2: N, y2: N }, ['x1', 'y1', 'x2', 'y2']),
    fn('browser_wheel', 'Scroll the mouse wheel at (x,y); negative delta_y zooms/scrolls up.', { x: N, y: N, delta_y: N }, ['delta_y']),
    fn('browser_type', 'Type text, into the element matching selector (focused first) or into whatever has focus.', { selector: S, text: S }, ['text']),
    fn('browser_press', 'Press a key, e.g. "Enter", "Escape", "ArrowUp", "Space", "KeyW".', { key: S }, ['key']),
    fn('browser_wait', 'Wait for a CSS selector to be visible, for text to appear, or a number of ms (max 10000).', { selector: S, text: S, ms: I }),
    fn('browser_text', 'Visible text of the page or of the element matching selector (truncated).', { selector: S }),
    fn('browser_eval', 'Evaluate a JavaScript expression INSIDE the page and return its JSON result (e.g. "document.querySelectorAll(\'button\').length"). Runs only in the page.', { expression: S }, ['expression']),
    fn('browser_screenshot', 'Take a screenshot. With a yes/no question and vision available, also returns what the vision model sees.', { name: S, question: S }),
    fn('browser_audit', 'UI measurements of the current page as text: overlapping or covered controls, content overflowing or cut, clipped/tiny text, small touch targets, low contrast, unnamed buttons, plus an accessibility-style tree. Prefer this over screenshots for layout problems. root = CSS selector to audit (default whole page); axe=true adds axe-core accessibility violations.', { root: S, axe: B }),
    fn('browser_console', 'Console errors/warnings and page errors since the last call, and blocked outside requests.', {}),
    fn('browser_viewport', 'Resize the viewport (e.g. 390x844 with mobile=true for a phone).', { width: I, height: I, mobile: B }, ['width', 'height']),
  ];

  async function run(n, a) {
    const p = await ensure();
    switch (n) {
      case 'browser_goto': {
        const target = abs(a.path);
        if (!allowedUrl(target, origin) || SAFE_SCHEMES.test(target)) return `refused: only ${origin} may be opened`;
        const r = await p.goto(target, { waitUntil: 'networkidle2', timeout: 30000 });
        return `opened ${p.url()} (HTTP ${r ? r.status() : '?'}), title: ${await p.title()}`;
      }
      case 'browser_click':
        if (a.selector) await p.click(String(a.selector));
        else if (a.text) await p.locator(`::-p-text(${String(a.text)})`).click();
        else return 'give selector or text';
        return 'clicked';
      case 'browser_click_xy':
        if (a.tap) await p.touchscreen.tap(+a.x, +a.y); else await p.mouse.click(+a.x, +a.y);
        return `${a.tap ? 'tapped' : 'clicked'} at ${+a.x},${+a.y}`;
      case 'browser_drag':
        await p.mouse.move(+a.x1, +a.y1); await p.mouse.down(); await p.mouse.move(+a.x2, +a.y2, { steps: 12 }); await p.mouse.up();
        return 'dragged';
      case 'browser_wheel':
        if (a.x !== undefined) await p.mouse.move(+a.x, +a.y);
        await p.mouse.wheel({ deltaY: +a.delta_y || 0 });
        return 'scrolled';
      case 'browser_type':
        if (a.selector) await p.focus(String(a.selector));
        await p.keyboard.type(String(a.text ?? ''), { delay: 10 });
        return 'typed';
      case 'browser_press': await p.keyboard.press(String(a.key)); return `pressed ${a.key}`;
      case 'browser_wait':
        if (a.selector) await p.waitForSelector(String(a.selector), { visible: true });
        else if (a.text) await p.waitForFunction(t => document.body && document.body.innerText.includes(t), {}, String(a.text));
        else await new Promise(r => setTimeout(r, Math.min(Math.max(0, +a.ms || 500), 10000)));
        return 'ok';
      case 'browser_text': {
        const t = await p.evaluate(sel => { const el = sel ? document.querySelector(sel) : document.body; return el ? el.innerText : null; }, a.selector ? String(a.selector) : null);
        return t === null ? `no element matches ${a.selector}` : cap(t.replace(/\n{3,}/g, '\n\n'));
      }
      case 'browser_eval': {
        const v = await p.evaluate(`(async () => { const v = await (${String(a.expression)}); try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } })()`);
        return cap(String(v), 4000);
      }
      case 'browser_screenshot': {
        const f = path.join(outDir, `${String(++shotN).padStart(2, '0')}-${String(a.name || 'shot').replace(/[^\w.-]/g, '_').slice(0, 40)}.png`);
        await p.screenshot({ path: f });
        st.shots.push(f);
        if (!a.question) return `saved ${f}`;
        if (!lookFn) return `saved ${f} (vision is off: describe what you need via browser_text/browser_eval instead)`;
        const r = await lookFn(f, String(a.question));
        return `saved ${f}\nvision ${r.verdict}: ${r.text}`;
      }
      case 'browser_audit': {
        const j = await ua.runAudit(p, { root: a.root ? String(a.root) : 'body', axe: !!a.axe }, o.moduleDir || path.join(HERE, '..', 'runtime', 'browser'));
        fs.mkdirSync(outDir, { recursive: true });
        const f = path.join(outDir, `${String(++auditN).padStart(2, '0')}-audit.json`);
        fs.writeFileSync(f, JSON.stringify(j, null, 1));
        return cap(ua.summarize(j, { maxLines: 60, axLines: 60 }), 9000) + `
(audit json saved: ${f})`;
      }
      case 'browser_console': {
        const out = [...st.console.splice(0)];
        if (st.blocked.length) out.push(`blocked outside requests (${st.blocked.length}): ${st.blocked.slice(-5).join(' | ')}`);
        return out.length ? cap(out.join('\n')) : 'no console errors or warnings';
      }
      case 'browser_viewport': {
        const w = Math.min(Math.max(320, +a.width || 1280), 2560), h = Math.min(Math.max(320, +a.height || 720), 1600);
        await p.setViewport({ width: w, height: h, isMobile: !!a.mobile, hasTouch: !!a.mobile });
        return `viewport ${w}x${h}${a.mobile ? ' (mobile, touch)' : ''}`;
      }
      default: return `unknown tool ${n}`;
    }
  }

  async function call(n, raw) {
    st.calls++;
    if (st.calls > o.maxToolCalls) return `tool budget used up (${o.maxToolCalls} calls): write your report now`;
    let a = {}; try { a = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch { return 'invalid JSON arguments'; }
    let text, ok = true;
    try { text = await timed(run(n, a), n === 'browser_goto' ? 35000 : n === 'browser_screenshot' && a.question ? 120000 : o.actionTimeoutMs + 2000); }
    catch (e) { ok = false; text = `error: ${String(e.message || e).split('\n')[0].slice(0, 300)}`; }
    st.log.push({ tool: n, args: a, ok, result: String(text).split('\n')[0].slice(0, 160) });
    return text;
  }

  async function close() {
    try { if (browser) await browser.close(); } catch {}
    browser = null; page = null;
    if (profile) { try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} profile = null; }
  }
  return { defs, call, close, state: st, origin };
}
