import { rows } from './data.mjs';
export function listCommand(opts = {}) {
  const items = rows.filter(r => !opts.tag || r.tags.includes(opts.tag));
  return items.map(r => `${r.id}\t${r.name}\t${r.qty}`).join('\n');
}
