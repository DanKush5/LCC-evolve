// One compact record per host per 5 seconds. UTC shards expire after seven days.
// Bucket separately by metric so unavailable hardware never appears as a zero.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const ranges = { hour: 3600e3, day: 86400e3, week: 7 * 86400e3 };
const day = ranges.day;
const metrics = ['cpuPct', 'ramGiB', 'gpuPct', 'vramGiB', 'slots', 'capacity', 'modelSlots', 'modelCapacity', 'queued', 'tps'];
const date = at => new Date(at).toISOString().slice(0, 10);
const file = (host, at) => createHash('sha256').update(host).digest('hex') + '.' + date(at) + '.jsonl';

export function activityHistory(home) {
  const dir = path.join(home, 'state', 'activity-history');
  const last = new Map();
  let cleaned;
  function record(host, at, sample, extra) {
    if (!Number.isFinite(at) || last.get(host) === Math.floor(at / 5000)) return;
    const row = { at };
    for (const key of metrics) {
      const value = extra?.[key] ?? sample?.averages?.[key]?.mean;
      if (Number.isFinite(value)) row[key] = Math.round(value * 100) / 100;
    }
    fs.mkdirSync(dir, { recursive: true });
    if (cleaned !== date(at)) {
      for (const name of fs.readdirSync(dir)) {
        const stamp = /^[a-f0-9]{64}\.(\d{4}-\d\d-\d\d)\.jsonl$/.exec(name)?.[1];
        if (stamp && stamp < date(at - ranges.week)) fs.unlinkSync(path.join(dir, name));
      }
      cleaned = date(at);
    }
    fs.appendFileSync(path.join(dir, file(host, at)), JSON.stringify(row) + '\n');
    last.set(host, Math.floor(at / 5000));
  }
  function read(host, range, now = Date.now()) {
    if (!Object.hasOwn(ranges, range)) throw new Error('Unknown timeline');
    const start = now - ranges[range], step = {hour:5000,day:600000,week:3600000}[range];
    const buckets = new Map();
    for (let at = Math.floor(start / day) * day; at <= now; at += day) {
      let content;
      try { content = fs.readFileSync(path.join(dir, file(host, at)), 'utf8'); }
      catch (err) { if (err.code === 'ENOENT') continue; throw err; }
      for (const line of content.split('\n')) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (!Number.isFinite(row?.at) || row.at < start || row.at > now) continue;
        const t = start + Math.floor((row.at - start) / step) * step;
        if (!buckets.has(t)) buckets.set(t, {});
        const sums = buckets.get(t);
        for (const key of metrics) if (Number.isFinite(row[key])) {
          const acc = sums[key] ||= [0, 0];
          acc[0] += row[key]; acc[1]++;
        }
      }
    }
    return { start, end: now, step, points: [...buckets].sort(([a],[b]) => a-b).map(([at, sums]) => ({
      at, ...Object.fromEntries(Object.entries(sums).map(([k,[sum,n]]) => [k, sum/n]))
    })) };
  }
  return { record, read };
}
