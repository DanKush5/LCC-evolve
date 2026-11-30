const TAX = 0.2;
export function toCents(x) { return Math.round(x * 100); }
export function lineTotal(price, qty) { return price * qty; }
export function applyDiscount(total, pct) {
  // pct is 0-100
  return total - total * pct / 100;
}
export function withTax(total) { return total + total * TAX; }
export function orderTotal(lines, pct = 0) {
  const sub = lines.reduce((a, l) => a + (l.qty > 0 ? lineTotal(l.price, l.qty) : 0), 0);
  const p = Math.min(100, Math.max(0, pct));
  return Math.round(withTax(applyDiscount(sub, p)) * 100) / 100;
}
