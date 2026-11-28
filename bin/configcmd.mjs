// `lc config ...`: view and edit the layered configuration (bin/config.mjs is the only reader/writer of files).
// Edits only ever touch user.json (or $LC_USER_CONFIG); shipped defaults are never modified.
import fs from 'node:fs';
import path from 'node:path';
import * as cfgm from './config.mjs';
import { didYouMean } from './suggest.mjs';

const USAGE = `usage: lc config                       summary: profile, harness, agents, model, key server values with their source, calibration, locks
       lc config get <key>             effective value and the layer it came from (a block such as "server" prints as JSON)
       lc config set <key> <value>     value is JSON (8, true, [1,2]) or a plain string; validated against the shipped settings
       lc config unset <key>           drop your override (back to default / profile / calibration)
       lc config lock|unlock <key>     keep calibration from changing the key (locked keys keep their effective value)
       lc config profile <name>        switch provider profile (${'anthropic, openai, ...'})
       lc config path                  where the config files live
       lc config validate              check user.json for unknown keys and bad profile/locks
       lc config import <config.json> [--force]   convert an old single-file config.json into user.json`;

export function knownKeys(home = cfgm.HOME) {
  const d = cfgm.readJson(cfgm.paths(home).defaults);
  delete d.$comment;
  return Object.keys(cfgm.leaves(d));
}
// a settable key is a default leaf, a child of a free-form map (server.env.X, agents.lead) or a map itself
export function isSettable(key, home = cfgm.HOME) {
  return cfgm.validateUser(cfgm.setKey({}, key, 0), home).every(p => p.key !== key);
}
const suggestKey = (key, home) => {
  const c = didYouMean(key, knownKeys(home), { max: 3 });
  return c.length ? ` Did you mean ${c.map(x => '`' + x + '`').join(', ')}?` : ' List all settings with: lc config get server (or see config/defaults.json).';
};
function parseValue(raw) {
  try { return JSON.parse(raw); } catch { return raw; }
}
const fmt = v => (typeof v === 'string' ? v : JSON.stringify(v));

export function lockedMsg(key) {
  return `${key} is locked (a lock stops auto-tuning and lc commands that change it). Unlock it with: lc config unlock ${key}`;
}

export function capacityText(cfg) {
  const s = cfg.orchestration;
  const lines = [];
  for (const k of ['leads', 'maxLeads', 'tasksPerWave', 'minTasksPerWave', 'maxTasksPerWave', 'parallelWaves']) {
    const v = s[k];
    const src = cfg.sources[`orchestration.${k}`] || 'default';
    lines.push(`  orchestration.${k}  ${String(v).padEnd(12)} (${src})`);
  }
  const activeTasks = cfg.coordination?.maxActiveTasks;
  const leads = s.leads;
  const parallelWaves = s.parallelWaves;
  const tasksPerWave = s.tasksPerWave;
  if (activeTasks && leads && parallelWaves && tasksPerWave) {
    const reasoning = `${activeTasks} active slots -> ${leads} leads x ${parallelWaves} parallel waves x ${tasksPerWave} tasks`;
    lines.push(`  reasoning: ${reasoning}`);
  }
  return lines.join('\n');
}

export function configSummary(cfg, home) {
  const P = cfgm.paths(home), s = cfg.server, src = k => cfg.sources[k] || 'default';
  const row = (k, v) => `  ${k.padEnd(22)} ${String(v).padEnd(14)} (${src(k)})`;
  const lines = [
    `profile      ${cfg.profile}${cfg.profileLabel && cfg.profileLabel !== cfg.profile ? ` (${cfg.profileLabel})` : ''}   harness ${cfg.harness}`,
    `agents       architect ${cfg.agents?.architect ?? '-'}, lead ${cfg.agents?.lead ?? '-'}, checker ${cfg.agents?.checker ?? '-'}`,
    `model        ${s.modelId}  ->  ${s.model}${fs.existsSync(s.model) ? '' : '   [file not downloaded]'}`,
    `server       ${s.host}:${s.port}   backend ${s.backend}`,
    row('server.ctx', s.ctx), row('server.parallel', s.parallel), row('server.threads', s.threads),
    row('server.batch', s.batch), row('server.ubatch', s.ubatch), row('server.ngl', s.ngl),
    row('server.flashAttn', s.flashAttn), row('server.cacheTypeK', s.cacheTypeK), row('server.cacheTypeV', s.cacheTypeV),
    row('server.kvUnified', s.kvUnified), row('server.cacheRamMB', s.cacheRamMB),
    `limits       VRAM ${cfg.limits?.maxVramPct}%${cfg.limits?.maxVramMB ? ` / ${cfg.limits.maxVramMB} MB` : ''}, RAM ${cfg.limits?.maxRamPct}%, CPU ${cfg.limits?.maxCpuPct}%`,
    `calibration  ${cfg.calibrationStatus}${cfg.calibrationStatus === 'none' || cfg.calibrationStatus === 'stale' ? '   (run `lc calibrate` or `lc gui`)' : ''}`,
    `locked       ${cfg.locked.length ? cfg.locked.join(', ') : '-'}`,
    `user config  ${P.user}${fs.existsSync(P.user) ? '' : '   [not created yet]'}`,
  ];
  for (const w of cfg.warnings || []) lines.push(`WARNING      ${w}`);
  if (cfg.orchestration) {
    lines.push('');
    lines.push('orchestration');
    for (const k of ['leads', 'maxLeads', 'tasksPerWave', 'minTasksPerWave', 'maxTasksPerWave', 'parallelWaves']) {
      const v = cfg.orchestration[k];
      lines.push(`  ${k.padEnd(18)} ${String(v).padEnd(12)} (${src(`orchestration.${k}`)})`);
    }
    const activeTasks = cfg.coordination?.maxActiveTasks;
    const leads = cfg.orchestration?.leads;
    const parallelWaves = cfg.orchestration?.parallelWaves;
    const tasksPerWave = cfg.orchestration?.tasksPerWave;
    if (activeTasks && leads && parallelWaves && tasksPerWave) {
      const reasoning = `${activeTasks} active slots -> ${leads} leads x ${parallelWaves} parallel waves x ${tasksPerWave} tasks`;
      lines.push(`  reasoning: ${reasoning}`);
    }
  }
  return lines.join('\n');
}

export async function main(argv, { home = cfgm.HOME, log = console.log } = {}) {
  const flags = new Set(argv.filter(a => a.startsWith('--')));
  const args = argv.filter(a => !a.startsWith('--'));
  const sub = args.shift();
  const P = cfgm.paths(home);
  const eff = () => cfgm.resolveConfig({ home });
  try {
    if (!sub || sub === 'show' || sub === 'summary') { log(configSummary(eff(), home)); return 0; }
    if (sub === 'help' || sub === '-h') { log(USAGE); return 0; }
    if (sub === 'path') {
      log(`user config: ${P.user}\ndefaults:    ${P.defaults}\nmodels:      ${P.catalog}\nprofiles:    ${P.profiles}\nschema:      ${P.schema}`);
      return 0;
    }
    if (sub === 'get') {
      const key = args[0];
      if (!key) { log('usage: lc config get <key>   e.g. lc config get server.parallel'); return 1; }
      const cfg = eff(), v = cfgm.getKey(cfg, key);
      if (v === undefined) { log(`no such setting: ${key}.${suggestKey(key, home)}`); return 1; }
      const leafSrc = cfg.sources[key] || Object.entries(cfg.sources).find(([k]) => k.startsWith(key + '.'))?.[1] || 'default';
      log(typeof v === 'object' && v !== null ? JSON.stringify(v, null, 2) : `${fmt(v)}   (${leafSrc}${cfg.locked.includes(key) ? ', locked' : ''})`);
      return 0;
    }
    if (sub === 'set') {
      const [key, ...rest] = args;
      if (!key || !rest.length) { log('usage: lc config set <key> <json-or-string>   e.g. lc config set server.parallel 6'); return 1; }
      if (cfgm.META_KEYS?.has(key) || ['profile', 'locked', 'calibration'].includes(key)) {
        log(`${key} has its own command: ${key === 'profile' ? 'lc config profile <name>' : key === 'locked' ? 'lc config lock|unlock <key>' : 'lc calibrate'}`); return 1;
      }
      const value = parseValue(rest.join(' '));
      const user = cfgm.readUser(home), next = cfgm.setKey(JSON.parse(JSON.stringify(user)), key, value);
      const bad = cfgm.validateUser(next, home).filter(p => p.key === key || key.startsWith(p.key + '.'));
      if (bad.length) { log(`${bad[0].msg}.${suggestKey(key, home)}`); return 1; }
      const def = cfgm.getKey(cfgm.readJson(P.defaults), key);
      if (typeof def === 'number' && typeof value !== 'number' && value !== 'auto') { log(`${key} takes a number, got ${JSON.stringify(value)}. Example: lc config set ${key} ${def}`); return 1; }
      if (typeof def === 'boolean' && typeof value !== 'boolean') { log(`${key} takes true or false, got ${JSON.stringify(value)}. Example: lc config set ${key} ${def}`); return 1; }
      cfgm.writeUser(next, home);
      log(`${key} = ${JSON.stringify(value)}  (saved to ${P.user})${eff().locked.includes(key) ? '  [note: locked, calibration will not change it]' : ''}`);
      return 0;
    }
    if (sub === 'unset') {
      const key = args[0];
      if (!key) { log('usage: lc config unset <key>'); return 1; }
      const user = cfgm.readUser(home);
      if (cfgm.getKey(userOnly(user), key) === undefined) { log(`${key} is not set in ${P.user} (nothing to unset). Effective value: ${fmt(cfgm.getKey(eff(), key))}`); return 0; }
      cfgm.delKey(user, key); cfgm.writeUser(user, home);
      log(`${key} unset; effective value now ${fmt(cfgm.getKey(eff(), key))} (${eff().sources[key] || 'default'})`);
      return 0;
    }
    if (sub === 'lock' || sub === 'unlock') {
      const key = args[0];
      if (!key) { log(`usage: lc config ${sub} <key>   e.g. lc config ${sub} server.parallel`); return 1; }
      if (sub === 'lock' && !knownKeys(home).includes(key)) { log(`cannot lock "${key}": not a setting.${suggestKey(key, home)}`); return 1; }
      const user = cfgm.readUser(home), set = new Set(Array.isArray(user.locked) ? user.locked : []);
      if (sub === 'lock') set.add(key); else set.delete(key);
      user.locked = [...set]; if (!user.locked.length) delete user.locked;
      cfgm.writeUser(user, home);
      log(sub === 'lock' ? `${key} locked at its effective value ${fmt(cfgm.getKey(eff(), key))}` : `${key} unlocked`);
      return 0;
    }
    if (sub === 'profile') {
      const name = args[0], have = cfgm.listProfiles(home).map(p => p.name);
      if (!name) { log(`profile: ${eff().profile}   available: ${have.join(', ')}\nswitch: lc config profile <name>`); return 0; }
      if (!have.includes(name)) { log(`unknown profile "${name}" (have: ${have.join(', ')}).${didYouMean(name, have).length ? ' Did you mean `' + didYouMean(name, have)[0] + '`?' : ''}`); return 1; }
      const user = cfgm.readUser(home); user.profile = name; cfgm.writeUser(user, home);
      log(`profile set to ${name}. Re-render the skills for that harness with: lc setup skills`);
      return 0;
    }
    if (sub === 'validate') {
      const user = cfgm.readUser(home), probs = cfgm.validateUser(user, home);
      if (!probs.length) { log(`${P.user}: ok`); return 0; }
      for (const p of probs) log(`${p.key}: ${p.msg}.${p.key !== 'profile' ? suggestKey(p.key, home) : ''} Fix: lc config unset ${p.key}`);
      return 1;
    }
    if (sub === 'import') {
      const file = args[0];
      if (!file) { log('usage: lc config import <old config.json> [--force]'); return 1; }
      if (!fs.existsSync(file)) { log(`file not found: ${file}`); return 1; }
      if (fs.existsSync(P.user) && !flags.has('--force')) { log(`${P.user} already exists; refusing to overwrite it. Re-run with --force to replace it (the old file is kept as ${path.basename(P.user)}.bak).`); return 1; }
      const old = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
      const user = cfgm.importLegacy(old, home);
      if (fs.existsSync(P.user)) fs.copyFileSync(P.user, P.user + '.bak');
      cfgm.writeUser(user, home);
      log(`imported ${file} -> ${P.user} (${Object.keys(cfgm.leaves(user)).length} overrides kept; everything equal to the new defaults was dropped)`);
      for (const p of cfgm.validateUser(user, home)) log(`  warning: ${p.msg}`);
      return 0;
    }
    log(`unknown config command "${sub}".${didYouMean(sub, ['get', 'set', 'unset', 'lock', 'unlock', 'profile', 'path', 'validate', 'import']).length ? ' Did you mean `lc config ' + didYouMean(sub, ['get', 'set', 'unset', 'lock', 'unlock', 'profile', 'path', 'validate', 'import'])[0] + '`?' : ''}\n${USAGE}`);
    return 1;
  } catch (e) { log(`lc config: ${e.message}`); return 1; }
}

export async function capacityMain(argv) {
  const cfg = cfgm.resolveConfig();
  console.log(capacityText(cfg));
  console.log('(planning view for the manager: leads keep 2-3 tasks in flight and never check load)');
  try {
    const { notLocalLine } = await import('./improve-distill.mjs');
    const nl = notLocalLine(cfgm.HOME);
    if (nl) console.log(nl);
  } catch {
    // skip if improve-distill not available
  }
  try {
    const load = await import('./coord.mjs');
    const summary = load.loadSummary(cfgm.HOME);
    console.log(`Load: ${summary.text}`);
  } catch {
    // skip if load summary not available
  }
  return 0;
}
const userOnly = user => cfgm.userOverrides(user);
