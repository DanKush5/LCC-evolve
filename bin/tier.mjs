// Capability tier of the active local model: "low" | "medium" | "high" (measured by `lc model measure`, bin/modelcap.mjs).
// Legacy names stay valid: guided = low, loose = high. Order: cfg.tier > catalogue entry (matched by cfg.model file) .capability/.tier > "low".
// Leads read skill/local-coder/tiers/<tier>/<file> when it exists (low has no folder: base files), else the base file.
import fs from 'node:fs';
import path from 'node:path';

export const ALIAS = { guided: 'low', loose: 'high', low: 'low', medium: 'medium', high: 'high' };
export const normTier = v => ALIAS[String(v ?? '').toLowerCase()] || null;
const entryTier = m => normTier(m?.capability) || normTier(m?.tier);

export function activeTier(cfg, catalog) {
  const c = normTier(cfg?.tier); if (c) return { tier: c, from: 'config' };
  const base = path.basename(String(cfg?.model || '')).toLowerCase();
  for (const [id, m] of Object.entries(catalog || {})) {
    if (m && m.file && path.basename(m.file).toLowerCase() === base && entryTier(m)) return { tier: entryTier(m), from: 'catalogue:' + id + (m.measured ? ' (measured ' + String(m.measured.date || '').slice(0, 10) + ')' : '') };
  }
  return { tier: 'low', from: 'default (not measured: run lc model measure)' };
}
// What `lc tier` prints about where the skills are read from. low has no tier folder: base skills.
export const tierReadLine = tier => (normTier(tier) || 'low') === 'low' ? 'base skills (no tier folder): read skill/local-coder/<file>' : `read skill/local-coder/tiers/${normTier(tier)}/<file> when it exists, else skill/local-coder/<file>`;
export function tierFile(home, tier, rel) {
  const t = normTier(tier) || 'low';
  const f = path.join(home, 'skill', 'local-coder', 'tiers', t, rel);
  return fs.existsSync(f) ? f : path.join(home, 'skill', 'local-coder', rel);
}