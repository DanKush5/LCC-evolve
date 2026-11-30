import { pad, money } from './format.mjs';
export function reportMargin(rows) {
  const lines = rows.map(r => pad(r.name, 10) + money(r.margin));
  return ['Margin', ...lines].join('\n');
}
