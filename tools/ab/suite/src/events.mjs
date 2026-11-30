export class Emitter {
  constructor() { this.h = new Map(); }
  on(name, fn) { (this.h.get(name) || this.h.set(name, []).get(name)).push(fn); return () => this.off(name, fn); }
  off(name, fn) { const a = this.h.get(name); if (a) this.h.set(name, a.filter(f => f !== fn)); }
  emit(name, ...args) { for (const f of this.h.get(name) || []) f(...args); }
}
