import { readFile, writeFile } from 'node:fs';
export function load(path, cb) {
  readFile(path, 'utf8', (err, txt) => {
    if (err) return err.code === 'ENOENT' ? cb(null, {}) : cb(err);
    try { cb(null, JSON.parse(txt)); } catch (e) { cb(e); }
  });
}
export function save(path, data, cb) { writeFile(path, JSON.stringify(data, null, 2), cb); }
export function update(path, fn, cb) {
  load(path, (err, data) => {
    if (err) return cb(err);
    let next;
    try { next = fn(data); } catch (e) { return cb(e); }
    save(path, next, err2 => cb(err2, next));
  });
}
