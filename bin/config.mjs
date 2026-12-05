// Layered configuration for lc-kit (contract: DESIGN-KIT.md section 2). The ONLY module that reads
// config files. Layers, later wins: defaults -> model catalogue hints -> provider profile ->
// user.calibration.values -> user.json overrides. (LC_CFG env stays in lc.mjs loadConfig.)
// Pure and synchronous: never probes hardware or spawns processes (calibrate/hwprobe do that).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const META = new Set(['setupDone', 'profile', 'locked', 'calibration', '$schema', '$comment']);
// keys whose object value is a free-form map (merged/replaced as a whole leaf for sources/validation)
const MAP_KEYS = new Set(['server.env', 'agents', 'roles']);

export function paths(home = HOME) {
  return {
    home,
    defaults: path.join(home, 'config', 'defaults.json'),
    catalog: path.join(home, 'config', 'models.json'),
    profiles: path.join(home, 'config', 'profiles'),
    schema: path.join(home, 'config', 'schema.json'),
    user: process.env.LC_USER_CONFIG ? path.resolve(process.env.LC_USER_CONFIG) : path.join(home, 'user.json'),
    hwCache: path.join(home, 'state', 'hw.json'),
    models: path.join(home, 'models'),
  };
}

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); }
  catch (e) { if (fallback !== undefined && e.code === 'ENOENT') return fallback; throw new Error(`cannot read ${file}: ${e.message}`); }
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export function deepMerge(a, b) {
  if (!isObj(a) || !isObj(b)) return b === undefined ? a : clone(b);
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isObj(v) && isObj(a[k]) ? deepMerge(a[k], v) : clone(v);
  return out;
}
const clone = v => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export function getKey(obj, key) { return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj); }
export function setKey(obj, key, value) {
  const parts = key.split('.'); let o = obj;
  for (const p of parts.slice(0, -1)) { if (!isObj(o[p])) o[p] = {}; o = o[p]; }
  o[parts.at(-1)] = value; return obj;
}
export function delKey(obj, key) {
  const parts = key.split('.'); const stack = []; let o = obj;
  for (const p of parts.slice(0, -1)) { if (!isObj(o?.[p])) return obj; stack.push([o, p]); o = o[p]; }
  delete o[parts.at(-1)];
  for (const [parent, p] of stack.reverse()) if (Object.keys(parent[p]).length === 0) delete parent[p]; else break;
  return obj;
}

// dotted leaf -> value; arrays and MAP_KEYS objects are leaves
export function leaves(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj || {})) {
    if (k.startsWith('$')) continue;
    const key = prefix ? `${prefix}.${k}` : k;
    if (isObj(v) && !MAP_KEYS.has(key) && Object.keys(v).length) leaves(v, key, out); else out[key] = v;
  }
  return out;
}

export function readUser(home = HOME) { return readJson(paths(home).user, {}); }
export function writeUser(user, home = HOME) {
  const f = paths(home).user, tmp = `${f}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(user, null, 2) + '\n');
  fs.renameSync(tmp, f);
}
// user.json minus meta keys = the override layer
export function userOverrides(user) { const o = {}; for (const [k, v] of Object.entries(user || {})) if (!META.has(k)) o[k] = v; return o; }

export function listProfiles(home = HOME) {
  const dir = paths(home).profiles;
  return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => readJson(path.join(dir, f)));
}
// Catalogue = config/models.json (shipped) overlaid per model id by state/models.local.json (machine-local, e.g. measured capability).
export function readCatalog(home = HOME) {
  const c = readJson(paths(home).catalog, {}); delete c.$comment;
  const l = readJson(path.join(home, 'state', 'models.local.json'), {});
  for (const [id, v] of Object.entries(l)) if (id !== '$comment' && v && typeof v === 'object') c[id] = { ...(c[id] || {}), ...v };
  return c;
}

// Last hardware probe written by hwprobe.mjs (state/hw.json); null when never probed.
export function cachedHardware(home = HOME) { return readJson(paths(home).hwCache, null); }
export function hwFingerprint(hw) {
  if (!hw) return null;
  return { driver:hw.gpu?.driver || null, gpu: hw.gpu?.name ?? 'none', vramMB: hw.gpu?.vramMB ?? 0, ramMB: Math.round((hw.ramMB ?? 0) / 1024) * 1024, cores: hw.cpu?.cores ?? 0 };
}

export function calibrationStatus(user, modelId, hw) {
  const c = user?.calibration;
  if (!c?.values) return 'none';
  if (c.model && c.model !== modelId) return 'stale';
  const a = hwFingerprint(hw), b = c.hw;
  if (a && b && (a.gpu !== b.gpu || a.vramMB !== b.vramMB || a.ramMB !== b.ramMB || a.cores !== b.cores || (b.driver && a.driver !== b.driver))) return 'stale';
  return ['sweep','sweep-partial'].includes(c.mode) ? c.mode : 'quick';
}

/**
 * Effective config. opts: { home, user (object, default read from disk), hw (probe, default state/hw.json) }.
 * Returns the old config.json shape (server.extraArgs/model path/threads number) plus
 * profile, harness, agents, limits, locked[], sources{}, calibrationStatus, server.modelId, home.
 */
export function resolveConfig(opts = {}) {
  const home = opts.home || HOME, P = paths(home);
  const user = opts.user ?? readUser(home);
  const hw = opts.hw === undefined ? cachedHardware(home) : opts.hw;
  const defaults = readJson(P.defaults);
  const catalog = readCatalog(home);
  const profileName = user.profile || defaults.profile;
  const profileFile = path.join(P.profiles, `${profileName}.json`);
  const profile = fs.existsSync(profileFile) ? readJson(profileFile) : null;
  const modelId = user.server?.model ?? defaults.server.model;
  const entry = catalog[modelId] || null;

  const layers = [
    ['default', strip(defaults)],
    ['model', entry ? { server: entry.server || {}, roles: entry.roles || {} } : {}],
    ['profile', profile ? { harness: profile.harness, agents: profile.agents } : {}],
    ['calibration', user.calibration?.values || {}],
    ['user', userOverrides(user)],
  ];
  let cfg = {}; const sources = {};
  for (const [name, layer] of layers) {
    cfg = deepMerge(cfg, layer);
    for (const k of Object.keys(leaves(layer))) sources[k] = name;
  }
  cfg.profile = profileName;
  cfg.profileLabel = profile?.label || profileName;
  if (!profile) cfg.warnings = [`profile "${profileName}" not found in config/profiles`];
  cfg.home = home;
  cfg.locked = [...new Set(Array.isArray(user.locked) ? user.locked : [])];
  cfg.calibrationReport = user.calibration?.report;
  cfg.calibrationStatus = calibrationStatus(user, modelId, hw);
  resolveAuto(cfg, sources, hw);
  resolveServer(cfg, home, modelId, entry);
  cfg.sources = sources;
  return cfg;
}
const strip = o => { const c = clone(o); delete c.$comment; return c; };

// Conservative values for "auto" leaves that no calibration filled (lc must always start).
export function autoFallbacks(cfg, hw) {
  const ramMB = hw?.ramMB || Math.round(os.totalmem() / 2 ** 20);
  const logical = hw?.cpu?.threads || (os.availableParallelism ? os.availableParallelism() : os.cpus().length);
  const cores = hw?.cpu?.cores || Math.max(1, Math.round(logical / 2));
  const lim = cfg.limits || {};
  const threads = Math.max(1, Math.min(cores, lim.maxThreads || cores));
  const parallel = typeof cfg.server?.parallel === 'number' ? cfg.server.parallel : 2;
  return {
    'server.ctx': 16384 * parallel,
    'server.parallel': 2,
    'server.threads': threads,
    'server.batch': 2048,
    'server.ubatch': 512,
    'server.backend': hw?.gpu?.vendor === 'nvidia' ? 'cuda' : (hw ? 'cpu' : 'cuda'),
    'server.cacheRamMB': Math.max(0, Math.min(24576, Math.floor(ramMB * 0.25))),
    'coordination.maxActiveTasks': Math.max(1, Math.round(parallel * 2 / 3)),
    // orchestration (owner 2026-11-24): GPU capacity decides how many tasks run at once, so how many leads and how big
    // their waves are. Leads spend part of their time thinking/verifying with nothing queued, hence the 1.5 overlap.
    // leads: ~3 tasks in flight each; tasksPerWave then fills the GPU with however many leads there are (fewer leads,
    // e.g. capped to save Claude tokens -> bigger waves), split over parallelWaves independent waves per lead
    'orchestration.leads': clampInt(Math.ceil(activeTasks(cfg) * 1.5 / 3), 1, cfg.orchestration?.maxLeads ?? 6),
    'orchestration.parallelWaves': 2,
    'orchestration.tasksPerWave': clampInt(Math.ceil(activeTasks(cfg) * 1.5 / num0(cfg.orchestration?.leads, 1) / num0(cfg.orchestration?.parallelWaves, 2)),
      cfg.orchestration?.minTasksPerWave ?? 2, cfg.orchestration?.maxTasksPerWave ?? 6),
    'power.recycleAboveGB': Math.max(4, Math.round(ramMB / 1024 * 0.58)),
    'power.recycleGrowthGB': Math.max(2, Math.round(ramMB / 1024 * 0.1)),
  };
}
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));
const num0 = (v, d) => (typeof v === 'number' ? v : d);
const activeTasks = cfg => num0(cfg.coordination?.maxActiveTasks, Math.max(1, Math.round(num0(cfg.server?.parallel, 2) * 2 / 3)));
function resolveAuto(cfg, sources, hw) {
  // dependency order: parallel -> maxActiveTasks -> tasksPerWave -> leads; the rest after
  const first = ['server.parallel', 'coordination.maxActiveTasks', 'orchestration.leads', 'orchestration.parallelWaves', 'orchestration.tasksPerWave'];
  const order = [...first, ...Object.keys(autoFallbacks(cfg, hw)).filter(k => !first.includes(k))];
  for (const k of order) {
    if (getKey(cfg, k) !== 'auto') continue;
    setKey(cfg, k, autoFallbacks(cfg, hw)[k]); sources[k] = 'auto-fallback';
  }
  for (const [k, v] of Object.entries(leaves(cfg))) if (v === 'auto') (cfg.warnings ||= []).push(`${k} is "auto" with no fallback`);
}

function resolveServer(cfg, home, modelId, entry) {
  const s = cfg.server;
  s.modelId = modelId;
  s.model = entry ? path.join(home, 'models', entry.file) : path.resolve(home, modelId);
  if (!path.isAbsolute(s.exe)) s.exe = path.join(home, s.exe);
  if (s.backend === 'cpu') s.ngl = 0;
  s.rawExtraArgs = s.extraArgs || [];
  s.extraArgs = buildServerArgs(s);
}

// llama-server flags from the structured server block (same flag set/order the old config used).
export function buildServerArgs(s) {
  const a = ['-ngl', String(s.ngl), '-fa', String(s.flashAttn), '--prio', String(s.prio), '-b', String(s.batch), '-ub', String(s.ubatch)];
  if (s.kvUnified) a.push('--kv-unified');
  a.push('--cache-type-k', s.cacheTypeK, '--cache-type-v', s.cacheTypeV, '--cache-ram', String(s.cacheRamMB));
  if (s.cacheReuseTokens > 0) a.push('--cache-reuse', String(s.cacheReuseTokens));
  if (Number(s.reasoningBudget) >= 0) a.push('--reasoning-budget', String(s.reasoningBudget));
  for (const x of s.rawExtraArgs ?? s.extraArgs ?? []) a.push(String(x));
  if (s.metrics !== false && !a.includes('--metrics')) a.push('--metrics'); // Prometheus /metrics: lc stats shows server tok/s
  if (!a.includes('--cors-origins')) a.push('--cors-origins', `http://${s.host}:${s.port}`);
  return a;
}

// Problems with a user.json (unknown keys, bad locks, bad profile). Returns [{ key, msg }].
export function validateUser(user, home = HOME) {
  const out = [], defaults = readJson(paths(home).defaults);
  const known = leaves(strip(defaults));
  const isKnown = k => k in known || Object.keys(known).some(d => k.startsWith(d + '.') && MAP_KEYS.has(d)) || [...MAP_KEYS].some(m => k === m || k.startsWith(m + '.'));
  for (const k of Object.keys(leaves(userOverrides(user)))) if (!isKnown(k) && !/^(fleet|worker)(\.|$)/.test(k)) out.push({ key: k, msg: `unknown setting "${k}"` });
  for (const k of user.locked || []) if (!(k in known)) out.push({ key: k, msg: `locked key "${k}" is not a setting` });
  if (user.profile && !fs.existsSync(path.join(paths(home).profiles, `${user.profile}.json`))) out.push({ key: 'profile', msg: `profile "${user.profile}" not found (have: ${listProfiles(home).map(p => p.name).join(', ')})` });
  return out;
}

// Import an old single-file config.json: keep only values that differ from the effective defaults.
export function importLegacy(old, home = HOME) {
  const user = {}, s = old.server || {}, xa = s.extraArgs || [];
  const flag = f => xa.includes(f), val = f => { const i = xa.indexOf(f); return i >= 0 ? xa[i + 1] : undefined; };
  const server = { port: s.port, host: s.host, ctx: s.ctx, parallel: s.parallel, threads: s.threads,
    ngl: num(val('-ngl')), flashAttn: val('-fa'), batch: num(val('-b')), ubatch: num(val('-ub')), kvUnified: flag('--kv-unified'),
    cacheTypeK: val('--cache-type-k'), cacheTypeV: val('--cache-type-v'), cacheRamMB: num(val('--cache-ram')),
    reasoningBudget: num(val('--reasoning-budget')), prio: num(val('--prio')), env: s.env, vision: s.vision, startTimeoutSec: s.startTimeoutSec };
  const cat = readCatalog(home), file = path.basename(s.model || '');
  const id = Object.entries(cat).find(([, e]) => e.file === file)?.[0];
  if (id) server.model = id; else if (s.model) server.model = s.model;
  const base = resolveConfig({ home, user: {}, hw: null });
  const diff = (k, v) => { if (v !== undefined && JSON.stringify(getKey(base, k)) !== JSON.stringify(v)) setKey(user, k, v); };
  for (const [k, v] of Object.entries(server)) if (k !== 'model') diff('server.' + k, v);
  if (server.model && server.model !== base.server.modelId) setKey(user, 'server.model', server.model);
  for (const [k, v] of Object.entries(leaves(old))) if (!k.startsWith('server.') && k in leaves(strip(readJson(paths(home).defaults)))) diff(k, v);
  return user;
}
const num = v => (v === undefined ? undefined : Number(v));

export function loadSchema(home = HOME) { return readJson(paths(home).schema, { groups: [], keys: {} }); }
