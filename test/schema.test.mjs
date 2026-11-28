import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { HOME, readJson, leaves } from '../bin/config.mjs';

const defaults = readJson(path.join(HOME, 'config', 'defaults.json'));
const schema = readJson(path.join(HOME, 'config', 'schema.json'));

const defaultLeaves = leaves(defaults);

// 1. Every leaf of defaults has a schema entry
const leafKeys = Object.keys(defaultLeaves);
for (const key of leafKeys) {
  const hasExact = schema.keys[key];
  const hasPrefix = Object.keys(schema.keys).some(k => k.startsWith(`${key}.`));
  if (!hasExact && !hasPrefix) {
    const missing = leafKeys.filter(k => !schema.keys[k] && !Object.keys(schema.keys).some(pk => pk.startsWith(`${k}.`)));
    throw new Error(`Missing schema entries for defaults leaves: ${missing.join(', ')}`);
  }
}

// 2. Meta keys have entries
assert.ok(schema.keys.profile, 'profile key missing');
assert.ok(schema.keys.locked, 'locked key missing');

// 3. Every schema key is valid
const validTypes = ['int', 'number', 'bool', 'string', 'enum', 'path', 'list', 'map'];
const tunableSet = new Set([
  'server.cacheReuseTokens', 'server.ctx', 'server.parallel', 'server.threads', 'server.ngl', 'server.flashAttn',
  'server.batch', 'server.ubatch', 'server.kvUnified', 'server.cacheTypeK', 'server.cacheTypeV',
  'server.cacheRamMB', 'compact.thresholdTokens', 'limits.maxVramPct', 'coordination.maxActiveTasks', 'orchestration.leads', 'orchestration.tasksPerWave',
  'orchestration.parallelWaves', 'power.recycleAboveGB', 'power.recycleGrowthGB'
]);

for (const [key, def] of Object.entries(schema.keys)) {
  // (a) exists in defaults leaves, or is profile/locked/agents.<x>
  if (key !== 'profile' && key !== 'locked' && !Object.hasOwn(defaultLeaves, key) && !key.startsWith('agents.')) {
    // Check if it's a parent of an agent key
    const agentMatch = key.match(/^agents\.([^.]+)$/);
    if (!agentMatch) {
      throw new Error(`Schema key "${key}" not found in defaults leaves or agents.*`);
    }
  }

  // (b) has group, label, help, type
  assert.ok(def.group, `Missing group for ${key}`);
  assert.ok(def.label, `Missing label for ${key}`);
  assert.ok(def.help, `Missing help for ${key}`);
  assert.ok(def.type, `Missing type for ${key}`);
  if (!validTypes.includes(def.type)) {
    throw new Error(`Invalid type "${def.type}" for ${key}`);
  }

  // help is a single sentence: ends with '.' and contains no newline
  if (def.help && def.help.includes('\n')) {
    throw new Error(`Help contains newline for ${key}`);
  }
  if (def.help && !def.help.endsWith('.')) {
    throw new Error(`Help does not end with '.' for ${key}`);
  }

  // (c) enum entries check
  if (def.type === 'enum' && def.options) {
    for (const opt of def.options) {
      assert.ok(opt, `Empty option in enum for ${key}`);
    }
    const defaultVal = defaultLeaves[key];
    if (defaultVal !== 'auto' && defaultVal !== null && defaultVal !== undefined) {
      if (!def.options.includes(defaultVal)) {
        throw new Error(`Default value ${defaultVal} not in options for ${key}`);
      }
    }
  }

  // (d) int/number entries with min/max
  if ((def.type === 'int' || def.type === 'number') && def.min !== undefined && def.max !== undefined) {
    assert.ok(def.min <= def.max, `min > max for ${key}`);
    const defaultVal = defaultLeaves[key];
    if (defaultVal !== undefined && typeof defaultVal === 'number') {
      assert.ok(defaultVal >= def.min && defaultVal <= def.max, `Default ${defaultVal} outside [${def.min}, ${def.max}] for ${key}`);
    }
  }

  // (e) "auto" keys
  if (defaultLeaves[key] === 'auto') {
    assert.ok(def.autoFallback, `Missing autoFallback for ${key}`);
    assert.ok(typeof def.autoFallback === 'string' && def.autoFallback.length > 0, `autoFallback must be non-empty string for ${key}`);
  }
}

// 4. tunable: true appears only on the allowed set
for (const [key, def] of Object.entries(schema.keys)) {
  if (def.tunable === true) {
    assert.ok(tunableSet.has(key), `tunable: true not allowed for ${key}`);
  }
}

// 5. schema.groups equals exactly the 14 expected names in order
const expectedGroups = [
  'Accounts & agents', 'Local model', 'GPU & server', 'Limits', 'Calibration',
  'Workers & queue', 'Loop', 'Exploration', 'Memory & library', 'VMs',
  'Browser testing', 'Red team', 'Power & idle', 'Advanced'
];
assert.deepStrictEqual(schema.groups, expectedGroups, 'schema.groups mismatch');

// 6. No duplicate keys in the raw schema text
// JSON.parse silently keeps the last duplicate, so scan the raw text instead
const rawText = fs.readFileSync(path.join(HOME, 'config', 'schema.json'), 'utf8');
const rawKeys = [...rawText.matchAll(/^ {4}"([^"]+)": \{/gm)].map(m => m[1]);
assert.deepStrictEqual(rawKeys.filter((k, i) => rawKeys.indexOf(k) !== i), [], 'Duplicate keys in raw schema text');
assert.strictEqual(rawKeys.length, Object.keys(schema.keys).length, 'Raw key count differs from parsed key count');
