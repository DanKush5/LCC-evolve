// Runs INSIDE an lc VM: holds one headless Edge/Chrome page (browsertools.mjs, origin-limited) and executes the
// local model's browser tool calls, which lc forwards through the VM broker as `vm exec` commands. Listens on the
// guest's own loopback only; the VM has no network adapter, so nothing here can reach the host or the internet.
// Usage: node drive.mjs <port> <appUrl> <shotDir> [viewport]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeBrowserTools } from './browsertools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [, , portArg = '9300', url, outDir = 'C:/lc/shots', viewport = '1280x720'] = process.argv;
const exe = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(p => fs.existsSync(p));
const tools = makeBrowserTools({ url, outDir, opts: { viewport, executablePath: exe, moduleDir: HERE, maxToolCalls: 100000 } });
const log = m => { try { fs.appendFileSync(path.join(HERE, 'drive.log'), `${new Date().toISOString()} ${m}\n`); } catch {} };

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; if (body.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    const send = obj => { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
    try {
      if (req.url === '/health') return send({ ok: true, exe });
      if (req.url === '/close') { await tools.close(); send({ ok: true }); return setTimeout(() => process.exit(0), 100); }
      if (req.url === '/call') {
        const { tool, args } = JSON.parse(body || '{}');
        const text = await tools.call(String(tool), JSON.stringify(args || {}));
        log(`${tool} -> ${String(text).split('\n')[0].slice(0, 120)}`);
        return send({ ok: true, text, shots: tools.state.shots });
      }
      res.writeHead(404); res.end();
    } catch (e) { send({ ok: false, text: `error: ${e.message}` }); }
  });
});
server.listen(+portArg, '127.0.0.1', () => log(`listening on ${portArg}, app ${url}, browser ${exe}`));
