function pad(s, n) { s = String(s); return s.length >= n ? s : s + ' '.repeat(n - s.length); }
function money(n) { return '$' + (Math.round(n * 100) / 100).toFixed(2); }
export function reportCosts(rows) {
  const lines = rows.map(r => pad(r.name, 10) + money(r.costs));
  return ['Costs', ...lines].join('\n');
}
