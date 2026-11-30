import { pad, money } from './format.mjs';
export function reportCosts(rows) {
  const lines = rows.map(r => pad(r.name, 10) + money(r.costs));
  return ['Costs', ...lines].join('\n');
}
