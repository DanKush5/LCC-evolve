// Claude usage gauge + cap-wait hold. The Claude Code status line (statusline.mjs) writes state/claude-usage.json;
// `lc usage` reads it; a hold marker (state/usage-hold.json) keeps the PC awake while the Claude session waits for the
// 5 h window to reset. Pure helpers: the idle watcher (power.mjs decide) takes the result as input.
import fs from 'node:fs';
import path from 'node:path';

export const USAGE_DEFAULTS = {
  staleMin: 10,        // gauge data older than this is reported as stale (never guessed)
  holdMarginMin: 10,   // a hold expires this long after its reset time
  autoHoldPct: 95,     // five_hour >= this with a future reset counts as a hold by itself
  sevenDayStopPct: 90,
  tiers: [70, 85, 95],
};
export const usageOpts = cfg => ({ ...USAGE_DEFAULTS, ...(cfg?.usage || {}) });
export const usageFiles = home => ({ state: path.join(home, 'state', 'claude-usage.json'), hold: path.join(home, 'state', 'usage-hold.json') });

// resets_at arrives as epoch seconds (or ms, or ISO): normalise to ms, null when unusable
export function toMs(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v))) { const n = +v; return n < 1e11 ? Math.round(n * 1000) : Math.round(n); }
  const t = Date.parse(v); return Number.isFinite(t) ? t : null;
}
const pctOf = w => (w && Number.isFinite(+w.used_percentage) ? +w.used_percentage : null);

// status-line JSON -> state record, or null when it carries no rate_limits (API-key users, before the first response)
export function extractUsage(j, now = Date.now()) {
  const rl = j && j.rate_limits; if (!rl) return null;
  const mk = w => (pctOf(w) == null ? null : { pct: pctOf(w), resetsAt: toMs(w.resets_at) });
  const five = mk(rl.five_hour), seven = mk(rl.seven_day);
  return five || seven ? { ts: now, five_hour: five, seven_day: seven } : null;
}

export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text); fs.renameSync(tmp, file);
}
export function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

// Honest reading: status 'ok' | 'stale' | 'reset' (the recorded window has ended; numbers are from before) | 'unknown'
export function gauge(rec, o = USAGE_DEFAULTS, now = Date.now()) {
  if (!rec || !rec.ts) return { status: 'unknown', tier: 'unknown', note: 'no usage data yet (status line has not run, or the account reports no rate_limits)' };
  const ageMin = (now - rec.ts) / 60000, f = rec.five_hour, s = rec.seven_day;
  let status = ageMin > o.staleMin ? 'stale' : 'ok';
  if (f && f.resetsAt && f.resetsAt <= now) status = 'reset';
  const p5 = f ? f.pct : null, p7 = s ? s.pct : null;
  let tier = 'normal';
  if (status === 'reset' || status === 'stale') tier = 'unknown';
  else if ((p5 != null && p5 >= o.tiers[2]) || (p7 != null && p7 >= o.sevenDayStopPct)) tier = 'hold';
  else if (p5 != null && p5 >= o.tiers[1]) tier = 'lean';
  else if (p5 != null && p5 >= o.tiers[0]) tier = 'careful';
  return { status, tier, ageMin, five: f, seven: s, ts: rec.ts };
}

export function readHold(home) { return readJson(usageFiles(home).hold); }
export function writeHold(home, { until, note = '' }, now = Date.now()) {
  writeAtomic(usageFiles(home).hold, JSON.stringify({ since: now, until, note }, null, 2));
}
export function clearHold(home) { try { fs.rmSync(usageFiles(home).hold, { force: true }); return true; } catch { return false; } }

// Hold the watcher honours: explicit marker (valid until until+margin) or auto-hold from the state file.
// Returns null or { source: 'marker'|'auto', until (ms, incl. margin), note }.
export function activeHold(home, o = USAGE_DEFAULTS, now = Date.now()) {
  const margin = o.holdMarginMin * 60000;
  const h = readHold(home);
  if (h && h.until && now < h.until + margin) return { source: 'marker', until: h.until + margin, note: h.note || '' };
  if (h && h.until) clearHold(home); // expired marker: remove so nothing lingers
  const rec = readJson(usageFiles(home).state), f = rec && rec.five_hour;
  if (f && f.pct >= o.autoHoldPct && f.resetsAt && f.resetsAt > now) return { source: 'auto', until: f.resetsAt + margin, note: `5h window at ${Math.round(f.pct)}%` };
  return null;
}

export const fmtClock = ms => (ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '?');
// A failed, stale or reset read prints `unknown` (never a percentage that could be read as 0) plus the reset time used
// and its source (the state file the reading came from).
export function gaugeLine(g, src = 'state/claude-usage.json') {
  if (g.status === 'unknown') return `unknown: ${g.note} (source: ${src})`;
  const reset = x => (x && x.resetsAt ? ` resets ${fmtClock(x.resetsAt)}` : ' reset time unknown');
  const age = g.ageMin < 1 ? 'just now' : `${Math.round(g.ageMin)} min ago`;
  if (g.status === 'stale' || g.status === 'reset') {
    const why = g.status === 'stale' ? `STALE (nothing has refreshed it for ${age}; do not rely on it)` : '(5h window has reset since; numbers are old)';
    const last = x => (x ? `last read ${Math.round(x.pct)}%,${reset(x)}` : 'n/a');
    return `5h unknown (${last(g.five)}) | 7d unknown (${last(g.seven)}) | ${why} | reset time from ${src} | tier: unknown`;
  }
  const w = x => (x ? `${Math.round(x.pct)}%${x.resetsAt ? ` resets ${fmtClock(x.resetsAt)}` : ''}` : 'n/a');
  return `5h ${w(g.five)} | 7d ${w(g.seven)} | data ${age} | source ${src} | tier: ${g.tier}`;
}
