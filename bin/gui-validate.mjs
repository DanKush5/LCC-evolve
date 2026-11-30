// bin/gui-validate.mjs
import { validHours } from './availability.mjs';
import { isFleetKey, validateFleetUser } from './gui-fleet.mjs';
import { paths, readJson, readUser, leaves, getKey, setKey, delKey, validateUser, loadSchema } from './config.mjs';

const MAP_KEYS = new Set(['profile', 'locked', 'calibration']);

function isKnown(key, defaults) {
  if (isFleetKey(key)) return true;
  const known = leaves(defaults);
  return key in known || Object.keys(known).some(d => key.startsWith(d + '.') && MAP_KEYS.has(d)) || [...MAP_KEYS].some(m => key === m || key.startsWith(m + '.'));
}

function validateType(key, value, defaultVal, schemaEntry) {
  const errs = [];
  const type = schemaEntry?.type;
  if (value === null && defaultVal === null) return [];
  if (type === 'int') {
    if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isFinite(value)) {
      errs.push(`int must be an integer number`);
    }
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errs.push(`number must be a finite number`);
    }
  } else if (type === 'bool') {
    if (typeof value !== 'boolean') {
      errs.push(`bool must be a boolean`);
    }
  } else if (type === 'enum') {
    const opts = schemaEntry.options;
    if (!opts || !opts.includes(value)) {
      errs.push(`must be one of: ${(opts || []).join(', ')}`);
    }
    // For enum types, 'auto' is only valid if it's in the options
    if (value === 'auto' && defaultVal === 'auto' && opts && opts.includes('auto')) {
      return [];
    }
  } else if (type === 'string' || type === 'path') {
    if (typeof value !== 'string') {
      errs.push(`string must be a string`);
    }
  } else if (type === 'list') {
    if (!Array.isArray(value)) {
      errs.push('list must be an array');
    } else if (schemaEntry.itemType === 'number') {
      value.forEach((n,i)=>{if(!Number.isFinite(n) || n < schemaEntry.itemMin || n > schemaEntry.itemMax) errs.push('Item '+(i+1)+' must be a number from 0 to 2');});
    }
  } else if (type === 'map') {
    if (typeof value !== 'object' || Array.isArray(value) || value === null) {
      errs.push(`map must be a plain object`);
    }
  }
  // "auto" accepted for int/number/bool/string types when default is "auto", but not for enum (enum already checked above)
  if (value === 'auto' && defaultVal === 'auto' && type !== 'enum') return [];
  // null accepted only when default is null
  if (value === null && defaultVal !== null) {
    errs.push(`null not allowed`);
  }
  // min/max
  if (type === 'int' || type === 'number') {
    const min = schemaEntry?.min;
    const max = schemaEntry?.max;
    const unit = schemaEntry?.unit ?? 'value';
    if (min !== undefined && value < min) errs.push(`must be >= ${min} ${unit}`);
    if (max !== undefined && value > max) errs.push(`must be <= ${max} ${unit}`);
  }
  return errs;
}

export function applyUserChanges(home, body = {}) {
  const defaults = readJson(paths(home).defaults);
  const schema = loadSchema(home).keys;
  const candidate = JSON.parse(JSON.stringify(readUser(home)));
  const errs = [];

  for (const [key, value] of Object.entries(body.set || {})) {
    if (!isKnown(key, defaults)) {
      errs.push({ key, msg: `unknown setting "${key}"` });
      continue;
    }
    const defaultVal = getKey(defaults, key);
    const schemaEntry = schema?.[key];
    if (schemaEntry?.readOnly) { errs.push({key,msg:'This value comes from the selected provider profile'}); continue; }
    const calibrated = getKey(candidate.calibration?.values,key);
    if (JSON.stringify(value) === JSON.stringify(defaultVal) && calibrated === undefined) {
      delKey(candidate, key);
    } else {
      setKey(candidate, key, value);
      if (schemaEntry) {
        for (const e of validateType(key, value, defaultVal, schemaEntry)) {
          errs.push({ key, msg: e });
        }
      }
    }
  }

  for (const key of body.unset || []) {
    if (!isKnown(key, defaults)) {
      errs.push({ key, msg: `unknown setting "${key}"` });
    } else {
      delKey(candidate, key);
    }
  }

  for (const sec of ['fleet', 'worker']) {
    if (body[sec] === undefined) continue;
    if (body[sec] === null) delete candidate[sec]; else candidate[sec] = body[sec];
  }

  if (body.setupDone === true) candidate.setupDone = true;

  if (body.profile !== undefined) {
    const defaultProfile = defaults.profile;
    if (body.profile === defaultProfile) {
      delete candidate.profile;
    } else {
      candidate.profile = body.profile;
    }
  }

  if (body.locked !== undefined) {
    if (!Array.isArray(body.locked)) {
      errs.push({ key: 'locked', msg: 'locked must be a list' });
    } else {
      const newLocked = Array.from(new Set(body.locked)).sort();
      if (newLocked.length === 0) delete candidate.locked;
      else candidate.locked = newLocked;
    }
  }

  const hours = candidate.power?.serviceHours ?? defaults.power?.serviceHours ?? '';
  const drain = candidate.power?.drainMinutes ?? defaults.power?.drainMinutes ?? 10;
  if (!validHours(hours, drain)) errs.push({ key: 'power.serviceHours', msg: 'use HH:MM-HH:MM longer than the drain interval, or leave empty for all day' });
  // problems already in the saved file (e.g. settings from a different install version) must not block an unrelated save such as
  // "Skip setup"; only problems this change introduces do
  const before = readUser(home), seen = new Set([...validateUser(before, home), ...validateFleetUser(before)].map(e => JSON.stringify(e)));
  for (const e of [...validateUser(candidate, home), ...validateFleetUser(candidate)]) if (!seen.has(JSON.stringify(e))) errs.push(e);

  if (errs.length > 0) return { ok: false, errors: errs };
  return { ok: true, user: candidate };
}
