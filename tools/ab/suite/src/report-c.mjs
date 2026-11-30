function pad(s, n) { s = String(s); return s.length >= n ? s : s + ' '.repeat(n - s.length); }
function money(n) { return '$' + (Math.round(n * 100) / 100).toFixed(2); }
export function reportMargin(rows) {
  const lines = rows.map(r => pad(r.name, 10) + money(r.margin));
  return ['Margin', ...lines].join('\n');
}
