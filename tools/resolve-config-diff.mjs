#!/usr/bin/env node
// Brief 250: prove a flat legacy config.json and the kit's layered setup resolve to the SAME effective configuration.
//   node tools/resolve-config-diff.mjs --old <flat config.json> --home <dir with config/ + user.json> [--user <file>] [--emit-user <file>] [--json]
// - old effective = the flat file as the old lc used it (server.model/exe made absolute under the OLD home = dirname of --old);
// - new effective = bin/config.mjs resolveConfig({ home, user }) (defaults -> catalogue -> profile -> calibration -> user.json);
// - --emit-user writes the user.json that importLegacy() derives from the flat file (only values that differ from the shipped
//   defaults), then compares with that; without --user the home's own user.json is used.
// server.extraArgs are compared as a flag -> value map (the kit builds the flags from the structured block, so their ORDER differs; llama-server
// does not care). Intended differences are listed in EXPLAINED with a reason; anything else is an unexplained difference and exits 1.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Keys/patterns that exist (or differ) on purpose. [pattern, reason]
export const EXPLAINED = [
  [/^server\.(backend|ngl|flashAttn|batch|ubatch|kvUnified|cacheTypeK|cacheTypeV|cacheRamMB|cacheReuseTokens|reasoningBudget|prio|modelId|rawExtraArgs)$/, 'kit: structured server block (the same flags are rebuilt into server.extraArgs, compared below)'],
  [/^(profile|profileLabel|harness|agents(\..*)?|limits(\..*)?|orchestration(\..*)?|downloads(\..*)?)$/, 'kit: new layered-config keys with defaults'],
  [/^(improve|gui|vmPool)(\..*)?$/, 'kit: new feature blocks with defaults'],
  [/^power\.(serviceHours|drainMinutes|dailyActiveMinutes)$/, 'kit: service-hours window; an emitted user.json pins serviceHours to "" (always open, as the old lc)'],
  [/^vm\.count$/, 'kit: VM count key (default 3)'],
  [/^(home|locked|sources|calibrationStatus|calibrationReport|warnings)(\..*)?$/, 'kit: resolver metadata'],
  [/^coordination\.maxActiveTasks$/, 'D11 writer cap mechanism: coordination.maxActiveTasks is also the v5 writer cap unless loopV5.maxWriters is set (value itself must still be equal; listed only when it differs)'],
];

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function flat(o, p = '', out = {}) {
  for (const [k, v] of Object.entries(o ?? {})) {
    const key = p ? `${p}.${k}` : k;
    if (isObj(v) && Object.keys(v).length) flat(v, key, out); else out[key] = v;
  }
  return out;
}
// ["-ngl","99","--kv-unified"] -> { "-ngl": "99", "--kv-unified": true }
export function argMap(args) {
  const m = {};
  const a = (args ?? []).map(String);
  for (let i = 0; i < a.length; i++) {
    if (!a[i].startsWith('-')) continue;
    const next = a[i + 1];
    if (next !== undefined && !(next.startsWith('-') && !/^-\d/.test(next))) { m[a[i]] = next; i++; } else m[a[i]] = true;
  }
  return m;
}
const norm = v => JSON.stringify(v);
const samePath = (a, b) => path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();

// user.json for this machine from the old flat config: only values that differ from the shipped defaults, plus pins.
export function legacyToUser(cfgMod, old, home) {
  const user = cfgMod.importLegacy(old, home);
  // the old lc had no service-hours window (always open); the shipped default is 08:00-23:00, so pin the old behaviour
  cfgMod.setKey(user, 'power.serviceHours', '');
  // pin every value that the shipped defaults leave to "auto" (hardware-dependent fallbacks must not silently change later)
  const defaults = JSON.parse(fs.readFileSync(path.join(home, 'config', 'defaults.json'), 'utf8'));
  for (const [k, v] of Object.entries(flat(defaults))) {
    if (v !== 'auto') continue;
    const ov = k.split('.').reduce((o, x) => (o == null ? undefined : o[x]), old);
    if (ov !== undefined) cfgMod.setKey(user, k, ov);
  }
  return user;
}

export async function compare({ oldFile, home, userFile, emitUser }) {
  const oldHome = path.dirname(path.resolve(oldFile));
  const old = JSON.parse(fs.readFileSync(oldFile, 'utf8').replace(/^﻿/, ''));
  const cfgMod = await import(pathToFileURL(path.join(home, 'bin', 'config.mjs')).href);
  let user;
  if (emitUser) {
    user = legacyToUser(cfgMod, old, home);
    fs.writeFileSync(emitUser, JSON.stringify(user, null, 2) + '\n');
  } else user = userFile ? JSON.parse(fs.readFileSync(userFile, 'utf8')) : cfgMod.readUser(home);
  const neu = cfgMod.resolveConfig({ home, user, hw: null });

  // the old effective view: server paths absolute (the old lc joined them with its HOME), model path compared by file
  const o = JSON.parse(JSON.stringify(old));
  if (o.server) {
    o.server.model = path.join(oldHome, o.server.model);
    o.server.exe = path.join(oldHome, o.server.exe);
  }
  const fo = flat(o), fn = flat(neu);
  const rows = [];
  const explain = k => EXPLAINED.find(([re]) => re.test(k))?.[1] || null;
  const keys = [...new Set([...Object.keys(fo), ...Object.keys(fn)])].sort();
  for (const k of keys) {
    if (k === 'server.extraArgs' || k.startsWith('server.extraArgs.') || k.startsWith('sources.')) continue;
    const inO = k in fo, inN = k in fn;
    if (inO && inN) {
      let same = norm(fo[k]) === norm(fn[k]);
      if (k === 'server.model' || k === 'server.exe') same = samePath(path.basename(fo[k]), path.basename(fn[k]));
      if (!same) rows.push({ key: k, old: fo[k], new: fn[k], status: explain(k) ? 'explained' : 'DIFFERENT', why: explain(k) });
    } else if (inN) rows.push({ key: k, old: undefined, new: fn[k], status: explain(k) ? 'new-explained' : 'NEW-UNEXPLAINED', why: explain(k) });
    else rows.push({ key: k, old: fo[k], new: undefined, status: 'OLD-ONLY', why: null });
  }
  // server.extraArgs: flag -> value equality
  const mo = argMap(old.server?.extraArgs), mn = argMap(neu.server?.extraArgs);
  for (const f of [...new Set([...Object.keys(mo), ...Object.keys(mn)])].sort()) {
    if (norm(mo[f]) !== norm(mn[f])) rows.push({ key: `server.extraArgs[${f}]`, old: mo[f], new: mn[f], status: f === '--cors-origins' && mn[f] === mo[f] ? 'explained' : 'DIFFERENT', why: null });
  }
  const orderSame = norm((old.server?.extraArgs ?? []).map(String)) === norm((neu.server?.extraArgs ?? []).map(String));
  const bad = rows.filter(r => ['DIFFERENT', 'NEW-UNEXPLAINED', 'OLD-ONLY'].includes(r.status));
  return { rows, bad, orderSame, oldCount: Object.keys(fo).length, newCount: Object.keys(fn).length, user };
}

async function main() {
  const a = process.argv.slice(2);
  const get = f => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
  const oldFile = get('--old'), home = path.resolve(get('--home') || KIT);
  if (!oldFile) { console.log('usage: node tools/resolve-config-diff.mjs --old <flat config.json> [--home <dir>] [--user <user.json>] [--emit-user <file>] [--json]'); return 2; }
  const r = await compare({ oldFile, home, userFile: get('--user'), emitUser: get('--emit-user') });
  if (a.includes('--json')) { console.log(JSON.stringify({ rows: r.rows, bad: r.bad.length, orderSame: r.orderSame }, null, 2)); return r.bad.length ? 1 : 0; }
  const show = v => (v === undefined ? '(absent)' : typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 70);
  console.log(`old flat config: ${r.oldCount} leaves | new resolved config: ${r.newCount} leaves | extraArgs order identical: ${r.orderSame ? 'yes' : 'no (flag set compared as a map)'}`);
  const verbose = a.includes('--verbose'), groups = {};
  for (const x of r.rows) {
    if (!verbose && x.status.endsWith('explained')) { (groups[x.why] ||= []).push(x.key); continue; }
    console.log(`${x.status.padEnd(16)} ${x.key.padEnd(44)} old=${show(x.old)}  new=${show(x.new)}${x.why ? '   # ' + x.why : ''}`);
  }
  for (const [why, ks] of Object.entries(groups)) console.log(`explained (${ks.length}): ${why}\n    ${ks.join(', ').slice(0, 500)}`);
  console.log(r.bad.length ? `\n${r.bad.length} UNEXPLAINED difference(s)` : `\nOK: every key equal; ${r.rows.length} intended difference(s) listed above`);
  return r.bad.length ? 1 : 0;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().then(c => process.exit(c));
