import { rows } from './data.mjs';
export function listCommand(opts = {}) {
  const items = rows.filter(r => !opts.tag || r.tags.includes(opts.tag));
  const fmt = opts.format || 'tsv';
  if (fmt === 'json') return JSON.stringify(items);
  if (fmt === 'table') {
    const cells = [['id', 'name', 'qty'], ...items.map(r => [String(r.id), r.name, String(r.qty)])];
    const w = [0, 1, 2].map(i => Math.max(...cells.map(c => c[i].length)));
    return cells.map(c => c.map((x, i) => x.padEnd(w[i])).join('  ').trimEnd()).join('\n');
  }
  if (fmt !== 'tsv') throw new Error('unknown format: ' + fmt);
  return items.map(r => `${r.id}\t${r.name}\t${r.qty}`).join('\n');
}
