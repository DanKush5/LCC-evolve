export class LRU {
  constructor({ max, ttl, now = Date.now } = {}) {
    if (!Number.isInteger(max) || max < 1) throw new RangeError('max must be a positive integer');
    this.max = max; this.ttl = ttl; this.now = now; this.m = new Map();
  }
  _live(k) {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (this.ttl != null && this.now() - e.t >= this.ttl) { this.m.delete(k); return undefined; }
    return e;
  }
  get(k) { const e = this._live(k); if (!e) return undefined; this.m.delete(k); this.m.set(k, e); return e.v; }
  set(k, v) {
    this.m.delete(k); this.m.set(k, { v, t: this.now() });
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value);
    return this;
  }
  has(k) { return !!this._live(k); }
  delete(k) { return this.m.delete(k); }
  get size() { return this.keys().length; }
  keys() { return [...this.m.keys()].filter(k => this._live(k)); }
}
