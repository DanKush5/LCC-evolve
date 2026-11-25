import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const RANK = { ok: 0, watch: 1, act: 2 };

export function readOpen(home) {
  const alertsFile = join(home, 'state', 'monitor', 'alerts.jsonl');
  if (!existsSync(alertsFile)) return [];
  const events = [];
  const ackedIds = new Set();
  for (const line of readFileSync(alertsFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // tolerate a corrupt line
    }
    if (!parsed || typeof parsed !== 'object') continue;
    if ('ack' in parsed) ackedIds.add(parsed.ack);
    else if ('id' in parsed) events.push(parsed);
  }
  return events.filter(e => !ackedIds.has(e.id));
}

export function waiterAlive(home, now) {
  const waiterFile = join(home, 'state', 'monitor', 'waiter.json');
  if (!existsSync(waiterFile)) return false;
  try {
    const data = JSON.parse(readFileSync(waiterFile, 'utf8'));
    const age = now - data.ts;
    if (age > 60000) return false;
    try {
      process.kill(data.pid, 0);
      return true;
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

export async function waitAlert(home, { severity = 'act', pollMs = 1000, now = Date.now, signal, sleep = () => new Promise(r => setTimeout(r, pollMs)) } = {}) {
  const waiterFile = join(home, 'state', 'monitor', 'waiter.json');
  const pid = process.pid;
  const requestedRank = RANK[severity];
  let ts = now();
  let intervalId;

  const startWaiter = () => {
    try {
      writeFileSync(waiterFile, JSON.stringify({ pid, severity, ts }));
    } catch {}
  };

  const stopWaiter = () => {
    try {
      unlinkSync(waiterFile);
    } catch {}
    if (intervalId) clearInterval(intervalId);
  };

  try {
    startWaiter();
    intervalId = setInterval(() => {
      ts = now();
      startWaiter();
    }, 20000);

    while (true) {
      if (signal?.aborted) {
        stopWaiter();
        return null;
      }
      const alerts = readOpen(home);
      const filtered = alerts.filter(a => RANK[a.sev] >= requestedRank);
      if (filtered.length > 0) return filtered[0];
      await sleep();
    }
  } finally {
    stopWaiter();
  }
}

export function notifyOwner(title, body, { run = spawn } = {}) {
  const text = `${title}\n${body}`;

  try {
    if (process.platform === 'win32') {
      const script = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $i=New-Object System.Windows.Forms.NotifyIcon; $i.Icon=[System.Drawing.SystemIcons]::Warning; $i.Visible=$true; $i.BalloonTipTitle=$env:LC_MON_TITLE; $i.BalloonTipText=$env:LC_MON_BODY; $i.ShowBalloonTip(10000); Start-Sleep -Seconds 11; $i.Dispose()`;
      const child = run('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', script], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, LC_MON_TITLE: title, LC_MON_BODY: body } });
      child.unref();
      child.on('error', () => {});
    } else {
      run('msg', ['*', '/TIME:30', text]);
    }
  } catch {
    run('msg', ['*', '/TIME:30', text]);
  }
}
