import { readFile, writeFile } from 'node:fs/promises';
export async function load(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}
export async function save(path, data) { await writeFile(path, JSON.stringify(data, null, 2)); }
export async function update(path, fn) { const next = await fn(await load(path)); await save(path, next); return next; }
