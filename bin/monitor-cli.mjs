#!/usr/bin/env node
/**
 * Monitor CLI - command line interface for the monitor system (docs/monitor-spec.md, "File split v2").
 * Exports: main(argv, ctx) -> exit code. argv = args after 'monitor'.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readState, openAlerts, ack, resolve, recentAlerts, formatAlert, monitorOpts } from './monitor.mjs';
import { waitAlert, waiterAlive } from './monitor-wait.mjs';
import { defaultProbes } from './monitor-probes-run.mjs';

const USAGE = 'Usage: lc monitor [--now | --model | log [--n N] | ack <id|all> | resolve <id|all> [--why "text"] | status | --wait-alert [--severity act|watch]]';

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--now') flags.now = true;
    else if (a === '--model') flags.model = true;
    else if (a === 'log') flags.log = true;
    else if (a === '--n') flags.n = parseInt(args[++i], 10);
    else if (a === 'ack') flags.ack = args[++i] ?? '';
    else if (a === 'resolve') flags.resolve = args[++i] ?? '';
    else if (a === '--why') flags.why = args[++i] ?? '';
    else if (a === 'status') flags.status = true;
    else if (a === '--wait-alert') flags.waitAlert = true;
    else if (a === '--severity') flags.severity = args[++i];
  }
  return flags;
}

export async function main(argv, ctx) {
  ctx = ctx ?? { home: process.cwd(), cfg: {} };
  ctx.cfg = ctx.cfg ?? {};
  if (!ctx.probes) ctx.probes = defaultProbes({ home: ctx.home, cfg: ctx.cfg, repos: [] });
  const flags = parseFlags(argv);

  if (flags.now) {
    const { check } = await import('./monitor-run.mjs');
    const result = await check(ctx, { force: true });
    const list = result.alerts?.length ? result.alerts : (result.findings ?? []);
    if (list.length === 0) console.log('monitor: all ok');
    else for (const f of list) console.log(formatAlert(f));
    return 0;
  }

  if (flags.model) {
    const { check } = await import('./monitor-run.mjs');
    const result = await check(ctx, { force: true, model: true });
    console.log(result.modelText ?? 'monitor: no model text');
    return 0;
  }

  if (flags.log) {
    const n = Number.isFinite(flags.n) && flags.n > 0 ? flags.n : 20;
    for (const a of openAlerts(ctx.home).slice(-n)) console.log(formatAlert(a));
    for (const a of recentAlerts(ctx.home, n).filter((x) => x.status === 'resolved')) console.log(`[${String(a.sev).toLowerCase()}] ${a.title} (id ${a.id}) resolved (${a.why || 'no reason'})`);
    const checksFile = join(ctx.home, 'state', 'monitor', 'checks.jsonl');
    if (existsSync(checksFile)) {
      const lines = readFileSync(checksFile, 'utf8').split('\n').filter(Boolean).slice(-5);
      console.log('\nLast checks:');
      for (const l of lines) console.log(l);
    }
    return 0;
  }

  if (flags.resolve !== undefined) {
    const open = openAlerts(ctx.home);
    if (!flags.resolve) {
      console.log(USAGE);
      return 1;
    }
    if (flags.resolve !== 'all' && !open.some((a) => a.id === flags.resolve)) {
      const ids = open.map((a) => a.id);
      const near = ids.filter((id) => id.startsWith(flags.resolve.slice(0, 2)));
      console.log(`monitor: no open alert "${flags.resolve}". Open ids: ${ids.join(', ') || 'none'}${near.length ? ` (did you mean ${near[0]}?)` : ''}. Resolve all: lc monitor resolve all --why "..."`);
      return 1;
    }
    console.log(`resolved: ${resolve(ctx.home, flags.resolve, flags.why ?? '', Date.now())}`);
    return 0;
  }

  if (flags.ack !== undefined) {
    if (!flags.ack) {
      console.log(USAGE);
      return 1;
    }
    console.log(`acknowledged: ${ack(ctx.home, flags.ack, Date.now())}`);
    return 0;
  }

  if (flags.status) {
    const state = readState(ctx.home);
    const o = monitorOpts(ctx.cfg);
    const busyLeftMin = Math.max(0, Math.ceil((o.everyBusyMin * 60000 - (state.busyMs ?? 0)) / 60000));
    console.log(`busy until next check: ${busyLeftMin}m`);
    console.log(`open alerts: ${openAlerts(ctx.home).length}`);
    console.log(`waiter alive: ${waiterAlive(ctx.home, Date.now()) ? 'yes' : 'no'}`);
    console.log(`hold: ${state.hold ? `set (alert ${state.hold.alertId})` : 'none'}`);
    console.log(`model calls today: ${state.model?.n ?? 0}`);
    return 0;
  }

  if (flags.waitAlert) {
    const alert = await waitAlert(ctx.home, { severity: flags.severity ?? 'act' });
    if (!alert) return 2;
    console.log(formatAlert(alert));
    return 0;
  }

  console.log(USAGE);
  return 1;
}
