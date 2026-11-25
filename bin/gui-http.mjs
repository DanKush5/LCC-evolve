// bin/gui-http.mjs - HTTP helpers for GUI settings server
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'",
  });
  res.end(JSON.stringify(obj));
}

export function hostOk(req, port) {
  const host = req.headers.host || '';
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function safeEq(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function tokenOk(req, token) {
  if (!token) return false;
  const header = req.headers['x-lc-token'];
  if (header) return safeEq(token, header);
  const url = new URL(req.url, 'http://x');
  const param = url.searchParams.get('t');
  if (param) return safeEq(token, param);
  return false;
}

export function readBody(req, limit = 1048576) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    req.on('data', chunk => {
      len += chunk.length;
      if (len > limit) {
        req.destroy();
        const err = new Error('body too large');
        err.status = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function serveStatic(guiDir, urlPath, res) {
  try {
    let decoded = decodeURIComponent(urlPath);
    if (decoded === '/') decoded = '/index.html';
    if (/\.\.|\\|\0/.test(decoded)) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const resolved = path.resolve(guiDir, '.' + decoded);
    if (!resolved.startsWith(path.resolve(guiDir) + path.sep)) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const ext = path.extname(decoded).toLowerCase();
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.json': 'application/json',
    }[ext];
    if (!mime) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'");
    fs.createReadStream(resolved).pipe(res);
  } catch {
    sendJson(res, 404, { error: 'not found' });
  }
}

export async function probeUp(host, port) {
  try {
    const res = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function runLc(home, cmd, extra = [], { timeoutMs = 120000 } = {}) {
  const file = path.join(home, 'bin', 'lc.mjs');
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const proc = spawn(process.execPath, [file, cmd, ...extra], {
      cwd: home,
      windowsHide: true,
      timeout: timeoutMs,
    });
    proc.stdout.on('data', chunk => { out += chunk.toString(); });
    proc.stderr.on('data', chunk => { err += chunk.toString(); });
    proc.on('error', () => resolve({ ok: false, output: proc?.stderr?.toString() || 'spawn error' }));
    proc.on('close', code => {
      resolve({ ok: code === 0, output: out.slice(-4000) + err.slice(-4000) });
    });
  });
}

export function openBrowser(url) {
  let cmd;
  let args;
  if (process.platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '""', url];
  } else if (process.platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }
  const p = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
  p.on('error', () => {});
  p.unref();
}
