#!/usr/bin/env node
// Brief 250: push this kit's CODE into a live local-coder install, safely and repeatably.
//   node tools/sync-live.mjs --live <dir> --staging <dir> [--dry-run] [--user <user.json>]   build/refresh a staging copy of live with the kit applied
//   node tools/sync-live.mjs --live <dir> --staging <dir> --swap [--backup <dir>] [--force]     back up live, then copy the staged result into live
//   node tools/sync-live.mjs --live <dir> --rollback <backup dir> [--dry-run]                   undo a swap
// What is copied: every file of the kit EXCEPT machine data (see NEVER). Skill text (skill/<name>/**, .md/.txt/.json/.mjs) is RENDERED with this
// machine's values ({{LC_HOME}}, {{ARCHITECT}} ...) so the live skill folders contain no placeholders. Files that exist only in live (live-only
// tools, records, data, caches) are never touched or deleted. user.json is created when live has none (from the old flat config.json via
// resolve-config-diff.mjs legacyToUser) and is never overwritten. state/node-path.txt is created when missing (the lc shims read it).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Never copied from the kit and never touched in live (machine data and live records). Top-level names / root files.
export const NEVER_DIRS = new Set(['.git', '.lc', '.lcmem', 'dev', 'local', 'models', 'runtime', 'secrets', 'state', 'logs', 'chats', 'library',
  'archive', 'qa-cards', 'node_modules', 'bench', 'baselines']);
export const NEVER_ROOT_FILES = new Set(['user.json', 'config.json', 'MODEL-EVAL.md', 'FINDINGS.md', 'EXPERIMENTS.md', 'MODEL-CAPABILITIES.md', 'DESIGN-V4.md', 'FLEET.md',
  '.gitignore', '.gitattributes']);
// Files the kit replaces but whose live version holds machine/history text: copied to docs/history/<name>-pre-sync.md first (once).
const ARCHIVE_FIRST = ['README.md', 'vm/README.md'];
const ARCHIVE_DIR = 'docs/history';
const NEVER_NAME = /(\.log|\.bak[^/]*|\.tmp|\.lc-kit-rendered)$/;
const RENDER_EXT = new Set(['.md', '.txt', '.json', '.mjs']);

const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const eolNorm = b => Buffer.from(b.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
const same = (a, b) => sha(eolNorm(a)) === sha(eolNorm(b));
const rd = f => fs.readFileSync(f);

export function kitFiles(kit) {
  const out = [];
  (function walk(dir, rel) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && e.isDirectory() && NEVER_DIRS.has(e.name)) continue;
      if (!rel && e.isFile() && NEVER_ROOT_FILES.has(e.name)) continue;
      if (e.name === 'node_modules' || e.name === '.lc' || e.name === '.lcmem') continue;
      if (NEVER_NAME.test(e.name)) continue;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (e.isFile()) out.push(r);
    }
  })(kit, '');
  return out.sort();
}

async function loadKitModules(kit) {
  const imp = f => import(pathToFileURL(path.join(kit, f)).href);
  return { cfgMod: await imp('bin/config.mjs'), render: await imp('bin/render-skills.mjs'), diffMod: await imp('tools/resolve-config-diff.mjs') };
}

// Build the plan: [{ rel, action: add|update|same, bytes, liveSha }] plus user.json / node-path items.
export async function buildPlan({ kit, live, userFile }) {
  const { cfgMod, render, diffMod } = await loadKitModules(kit);
  let user, userAction = 'keep';
  const liveUser = path.join(live, 'user.json');
  if (fs.existsSync(liveUser)) user = JSON.parse(rd(liveUser).toString('utf8').replace(/^﻿/, ''));
  else if (userFile) { user = JSON.parse(rd(userFile).toString('utf8')); userAction = 'add'; }
  else if (fs.existsSync(path.join(live, 'config.json'))) {
    user = diffMod.legacyToUser(cfgMod, JSON.parse(rd(path.join(live, 'config.json')).toString('utf8').replace(/^﻿/, '')), kit);
    userAction = 'add';
  } else { user = {}; userAction = 'add'; }
  const cfg = cfgMod.resolveConfig({ home: kit, user, hw: null });
  cfg.home = live;
  const vars = render.renderVars('claude-code', cfg, path.join(live, 'skill'));
  const files = [];
  for (const rel of kitFiles(kit)) {
    let bytes = rd(path.join(kit, rel));
    if (/^skill\/[^/]+\//.test(rel) && !rel.startsWith('skill/agents/') && RENDER_EXT.has(path.extname(rel).toLowerCase())) {
      bytes = Buffer.from(render.renderText(bytes.toString('utf8'), vars, rel), 'utf8');
    }
    const lf = path.join(live, rel), has = fs.existsSync(lf);
    const cur = has ? rd(lf) : null;
    files.push({ rel, action: !has ? 'add' : same(cur, bytes) ? 'same' : 'update', bytes, liveSha: cur ? sha(cur) : null });
  }
  // Live-record files that the kit also ships (README.md, vm/README.md): archive the live version once before it is replaced, so no live-only text is lost.
  for (const rel of ARCHIVE_FIRST) {
    const f = files.find(x => x.rel === rel), dst = ARCHIVE_DIR + '/' + rel.split('/').join('-').replace(/[.]md$/, '') + '-pre-sync.md';
    if (f && f.action === 'update' && !fs.existsSync(path.join(live, dst))) files.push({ rel: dst, action: 'add', bytes: rd(path.join(live, rel)), liveSha: null });
  }
  return { files, user, userAction, vars };
}

function liveOnly(kit, live) {
  const mine = new Set(kitFiles(kit));
  const out = [];
  const codeDirs = ['bin', 'skill', 'vm', 'prompts', 'test', 'tools', 'docs', 'setup', 'config', 'gui', 'fleet-setup'];
  for (const d of codeDirs) {
    const base = path.join(live, d);
    if (!fs.existsSync(base)) continue;
    (function walk(dir, rel) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const r = `${rel}/${e.name}`;
        if (e.name === 'node_modules' || e.name === '.lc' || e.name === '.lcmem') continue;
        if (e.isDirectory()) walk(path.join(dir, e.name), r); else if (!mine.has(r)) out.push(r);
      }
    })(base, d);
  }
  return out.sort();
}

function copyLiveCode(live, staging) {
  // staging = a copy of live's CODE and config (heavy data dirs are not copied; the staging test home gets its own empty state)
  fs.mkdirSync(staging, { recursive: true });
  for (const e of fs.readdirSync(live, { withFileTypes: true })) {
    if (e.isDirectory() && NEVER_DIRS.has(e.name)) continue;
    if (/\.bak/.test(e.name)) continue;
    const src = path.join(live, e.name), dst = path.join(staging, e.name);
    fs.cpSync(src, dst, { recursive: true, filter: s => !/[\\/](node_modules|\.lc|\.lcmem)([\\/]|$)/.test(s) && !NEVER_NAME.test(path.basename(s)) });
  }
}

export async function stage({ kit = KIT, live, staging, dry = false, userFile }) {
  const plan = await buildPlan({ kit, live, userFile });
  const c = { add: 0, update: 0, same: 0 };
  for (const f of plan.files) c[f.action]++;
  const lo = liveOnly(kit, live);
  const summary = { counts: c, user: plan.userAction, liveOnly: lo };
  if (dry) return { ...summary, dry: true, plan };
  if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
  copyLiveCode(live, staging);
  const manifest = { kit, live, at: new Date().toISOString(), files: [], userAction: plan.userAction };
  for (const f of plan.files) {
    if (f.action === 'same') continue;
    const dst = path.join(staging, f.rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, f.bytes);
    manifest.files.push({ rel: f.rel, action: f.action, liveSha: f.liveSha });
  }
  if (plan.userAction === 'add') fs.writeFileSync(path.join(staging, 'user.json'), JSON.stringify(plan.user, null, 2) + '\n');
  // the staging test home gets its own state/ (never live's); node-path for the lc shims
  fs.mkdirSync(path.join(staging, 'state'), { recursive: true });
  fs.writeFileSync(path.join(staging, 'state', 'node-path.txt'), process.execPath + '\n');
  fs.writeFileSync(path.join(staging, '.sync-manifest.json'), JSON.stringify(manifest, null, 2));
  return { ...summary, manifest };
}

export function swap({ live, staging, backup, force = false, dry = false }) {
  const mf = path.join(staging, '.sync-manifest.json');
  if (!fs.existsSync(mf)) throw new Error(`no staging manifest at ${mf}: run the staging step first (tools/sync-live.mjs --live <dir> --staging <dir>)`);
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  const changed = [];
  for (const f of m.files) {
    const lf = path.join(live, f.rel);
    const cur = fs.existsSync(lf) ? sha(rd(lf)) : null;
    if (cur !== f.liveSha) changed.push(f.rel);
  }
  if (changed.length && !force) throw new Error(`live changed after the staging copy was built (${changed.length} file(s): ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', ...' : ''}). Re-run the staging step, or pass --force to overwrite anyway`);
  const bdir = backup || path.join(live, 'state', `backup-pre-250-${new Date().toISOString().slice(0, 10)}`);
  const rec = { at: new Date().toISOString(), live, backedUp: [], added: [], userAdded: false, nodePathAdded: false };
  const todo = m.files.map(f => f.rel);
  const addUser = m.userAction === 'add' && !fs.existsSync(path.join(live, 'user.json'));
  const addNode = !fs.existsSync(path.join(live, 'state', 'node-path.txt'));
  if (dry) return { backupDir: bdir, files: todo.length, user: addUser, nodePath: addNode, dry: true };
  fs.mkdirSync(bdir, { recursive: true });
  // the whole live config + the bits that change are backed up before anything is written
  for (const rel of todo) {
    const lf = path.join(live, rel);
    if (fs.existsSync(lf)) { const b = path.join(bdir, 'files', rel); fs.mkdirSync(path.dirname(b), { recursive: true }); fs.copyFileSync(lf, b); rec.backedUp.push(rel); }
    else rec.added.push(rel);
  }
  if (fs.existsSync(path.join(live, 'config.json'))) fs.copyFileSync(path.join(live, 'config.json'), path.join(bdir, 'config.json'));
  fs.writeFileSync(path.join(bdir, 'manifest.json'), JSON.stringify({ ...rec, userAdded: addUser, nodePathAdded: addNode }, null, 2));
  for (const rel of todo) {
    const dst = path.join(live, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(staging, rel), dst);
  }
  if (addUser) fs.copyFileSync(path.join(staging, 'user.json'), path.join(live, 'user.json'));
  if (addNode) { fs.mkdirSync(path.join(live, 'state'), { recursive: true }); fs.copyFileSync(path.join(staging, 'state', 'node-path.txt'), path.join(live, 'state', 'node-path.txt')); }
  return { backupDir: bdir, files: todo.length, user: addUser, nodePath: addNode };
}

export function rollback({ live, backup, dry = false }) {
  const mf = path.join(backup, 'manifest.json');
  if (!fs.existsSync(mf)) throw new Error(`not a sync backup (no manifest.json): ${backup}`);
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  if (dry) return { restore: m.backedUp.length, remove: m.added.length + (m.userAdded ? 1 : 0) + (m.nodePathAdded ? 1 : 0), dry: true };
  for (const rel of m.backedUp) { const dst = path.join(live, rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(path.join(backup, 'files', rel), dst); }
  for (const rel of m.added) fs.rmSync(path.join(live, rel), { force: true });
  if (m.userAdded) fs.rmSync(path.join(live, 'user.json'), { force: true });
  if (m.nodePathAdded) fs.rmSync(path.join(live, 'state', 'node-path.txt'), { force: true });
  return { restore: m.backedUp.length, remove: m.added.length + (m.userAdded ? 1 : 0) + (m.nodePathAdded ? 1 : 0) };
}

async function main() {
  const a = process.argv.slice(2);
  const get = f => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
  const has = f => a.includes(f);
  const live = get('--live') && path.resolve(get('--live')), staging = get('--staging') && path.resolve(get('--staging'));
  const usage = () => { console.log(`usage:
  node tools/sync-live.mjs --live <dir> --staging <dir> [--dry-run] [--user <user.json>]   build a staging copy of live with this kit applied (prints what changes)
  node tools/sync-live.mjs --live <dir> --staging <dir> --swap [--backup <dir>] [--force] [--dry-run]   back up live, then copy the staging result into live
  node tools/sync-live.mjs --live <dir> --rollback <backup dir> [--dry-run]               restore live from a swap backup`); return 2; };
  if (!live || !fs.existsSync(path.join(live, 'bin', 'lc.mjs'))) { console.log(`--live must be a local-coder home (no bin/lc.mjs in ${live ?? '(missing)'})`); return usage(); }
  if (live.toLowerCase() === KIT.toLowerCase()) { console.log('live and kit are the same folder'); return 2; }
  try {
    if (has('--rollback')) {
      const r = rollback({ live, backup: path.resolve(get('--rollback')), dry: has('--dry-run') });
      console.log(`${r.dry ? 'would restore' : 'restored'} ${r.restore} file(s), ${r.dry ? 'would remove' : 'removed'} ${r.remove} added file(s)`);
      return 0;
    }
    if (!staging) return usage();
    if (has('--swap')) {
      const r = swap({ live, staging, backup: get('--backup') && path.resolve(get('--backup')), force: has('--force'), dry: has('--dry-run') });
      console.log(`${r.dry ? 'would swap' : 'swapped'} ${r.files} file(s) into ${live}${r.user ? ' + user.json' : ''}${r.nodePath ? ' + state/node-path.txt' : ''}; backup: ${r.backupDir}`);
      if (!r.dry) console.log(`rollback: node "${path.join(KIT, 'tools', 'sync-live.mjs')}" --live "${live}" --rollback "${r.backupDir}"`);
      return 0;
    }
    const r = await stage({ live, staging, dry: has('--dry-run'), userFile: get('--user') });
    console.log(`${r.dry ? 'would change' : 'staged'}: add ${r.counts.add}, update ${r.counts.update}, same ${r.counts.same}; user.json: ${r.user}; live-only files kept: ${r.liveOnly.length}`);
    if (r.dry) { for (const f of r.plan.files) if (f.action !== 'same') console.log(`  ${f.action.padEnd(6)} ${f.rel}`); }
    if (!r.dry) console.log(`staging: ${staging}`);
    return 0;
  } catch (e) { console.log('sync-live: ' + e.message); return 1; }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().then(c => process.exit(c));
