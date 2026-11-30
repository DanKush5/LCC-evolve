export function pad(s, n) { s = String(s); return s.length >= n ? s : s + ' '.repeat(n - s.length); }
export function money(n) { return '$' + (Math.round(n * 100) / 100).toFixed(2); }
