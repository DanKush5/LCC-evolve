import { pad, money } from './format.mjs';
export function reportSales(rows) {
  const lines = rows.map(r => pad(r.name, 10) + money(r.sales));
  return ['Sales', ...lines].join('\n');
}
