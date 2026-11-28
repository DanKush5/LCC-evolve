// bin/gui-lib.mjs - ES module for GUI payload, models, lock, hardware
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Imports from ./config.mjs
import {
  paths,
  readJson,
  readUser,
  resolveConfig,
  leaves,
  getKey,
  readCatalog,
  cachedHardware,
  listProfiles,
  loadSchema,
} from './config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Get flat leaves of defaults, excluding $comment.
 * Replaces the `agents` leaf by its three sub-keys.
 */
export function defaultsFlat(home) {
  const defs = readJson(paths(home).defaults);
  const out = {};
  for (const [k, v] of Object.entries(defs)) {
    if (k === '$comment') continue;
    if (k === 'agents') {
      if (v?.architect !== undefined) out['agents.architect'] = v.architect;
      if (v?.lead !== undefined) out['agents.lead'] = v.lead;
      if (v?.checker !== undefined) out['agents.checker'] = v.checker;
    } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      for (const [sk, sv] of Object.entries(v)) out[k + '.' + sk] = sv;
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Build payload for GUI.
 */
export function buildPayload(home) {
  let schema;
  try {
    schema = loadSchema(home);
  } catch {
    return { ok: false, error: 'failed to load schema' };
  }
  const cfg = resolveConfig({ home });
  const defaults = { ...defaultsFlat(home), ...leaves(readJson(paths(home).defaults)) };
  const effective = {};
  for (const key of Object.keys(defaults)) {
    if (key === 'server.extraArgs') {
      effective[key] = cfg.server.rawExtraArgs;
    } else if (key === 'server.model') {
      effective[key] = cfg.server.modelId;
    } else {
      effective[key] = getKey(cfg, key);
    }
  }
  effective.profile = cfg.profile;

  // sources: copy cfg.sources, fill agents keys
  const sources = { ...cfg.sources };
  for (const key of Object.keys(defaults)) {
    if (key.startsWith('agents.')) {
      if (sources.agents !== undefined) {
        sources[key] = sources.agents;
      } else if (sources['agents.' + key.split('.').at(-1)] !== undefined) {
        sources[key] = sources['agents.' + key.split('.').at(-1)];
      } else {
        sources[key] = 'default';
      }
    }
  }

  const user = readUser(home);
  return {
    effective,
    defaults,
    sources,
    locked: cfg.locked,
    user,
    calibrationStatus: cfg.calibrationStatus,
    schema,
    hw: cachedHardware(home),
    profiles: listProfiles(home).map(p => ({ name: p.name, label: p.label || p.name })),
    firstRun: !user.setupDone,
    joining: fs.existsSync(path.join(home,'secrets','joining.json')),
    localModel: !(cfg.fleet?.enabled && cfg.fleet.useLocal === false),
    home,
  };
}

/**
 * Lock/unlock a setting. Does not write.
 */
export function lockChange(home, key, locked) {
  const schema = loadSchema(home);
  const user = readUser(home);
  const userLocks = Array.isArray(user.locked) ? user.locked : [];
  const locks = new Set(userLocks);

  // Check unknown key
  const entry = schema.keys?.[key];
  if (!entry) {
    return { ok: false, error: 'unknown setting "' + key + '"' };
  }

  const tunable = schema.keys?.[key]?.tunable;
  if (!tunable) {
    return { ok: false, error: key + ' is not tunable by calibration, so it cannot be locked' };
  }

  if (locked) {
    locks.add(key);
  } else {
    locks.delete(key);
  }

  const userLocksArr = locks.size === 0 ? [] : Array.from(locks).sort();
  return { ok: true, user: { ...user, locked: userLocksArr } };
}

/**
 * Get models info.
 */
export function modelsInfo(home) {
  let catalogue;
  try {
    catalogue = readCatalog(home);
  } catch {
    return { ok: false, error: 'failed to read catalog' };
  }
  const cfg = resolveConfig({ home });
  const currentModelId = cfg.server.modelId;


  const models = Object.entries(catalogue).map(([id, info]) => {
    if (!info || typeof info !== 'object') return null;
    return {
      id,
      label: info.label || id,
      description:info.description,
      file: info.file,
      sizeGB: info.sizeGB,
      minVramGB: info.minVramGB,
      present: fs.existsSync(path.join(paths(home).models, info.file)),
      fit: computeFit(info, cachedHardware(home)),
    };
  }).filter(Boolean);

  const known = new Set(models.map(m => m.file.toLowerCase()));
  const dir = paths(home).models;
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    if (f.isFile() && /\.gguf$/i.test(f.name) && !known.has(f.name.toLowerCase())) {
      models.push({ id: 'models/' + f.name, label: f.name, file: f.name, present: true,
        sizeGB: +(fs.statSync(path.join(dir, f.name)).size / 1e9).toFixed(1), fit: 'unknown' });
    }
  }
  if (!models.some(m => m.id === currentModelId)) models.push({id: currentModelId, label: currentModelId, present: fs.existsSync(cfg.server.model)});
  return { current: currentModelId, models };
}

function computeFit(model, hw) {
  if (!model || typeof model !== 'object') return 'unknown';
  if (!hw) return 'unknown';
  if (!hw.gpu) return 'no';
  const vramMB = hw.gpu.vramMB;
  if (vramMB === null || vramMB === undefined) return 'no';
  const minMB = model.minVramGB * 1024;
  const thresholdMB = minMB * 0.85;
  if (vramMB >= minMB) return 'yes';
  if (vramMB >= thresholdMB) return 'tight';
  return 'no';
}

/**
 * Read hardware with optional refresh.
 */
export async function readHw(home, refresh) {
  try {
    const m = await import(new URL('./hwprobe.mjs', import.meta.url).href);
    return await m.probeHardware({ home, refresh: !!refresh });
  } catch {
    return cachedHardware(home);
  }
}

export { applyUserChanges } from './gui-validate.mjs';
