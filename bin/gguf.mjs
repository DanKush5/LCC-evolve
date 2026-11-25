// GGUF header reader (metadata only, never reads tensor data) + KV size estimate.
// Hand-written by lead-calib after the local model failed this file twice (TRUNCATED/NO_EDITS).
import fs from 'node:fs';

const FIXED = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
const KV_BYTES = { f32: 4, f16: 2, bf16: 2, q8_0: 34 / 32, q4_0: 18 / 32, q4_1: 20 / 32, q5_0: 22 / 32, q5_1: 24 / 32 };

class Cursor {
  constructor(fd) { this.fd = fd; this.pos = 0; }
  read(n) {
    const b = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      const r = fs.readSync(this.fd, b, got, n - got, this.pos + got);
      if (r <= 0) throw new Error('eof');
      got += r;
    }
    this.pos += n;
    return b;
  }
  skip(n) { this.pos += n; }
  u32() { return this.read(4).readUInt32LE(0); }
  u64() { return Number(this.read(8).readBigUInt64LE(0)); }
  str() { const n = this.u64(); if (n > 1 << 20) throw new Error('string too long'); return this.read(n).toString('utf8'); }
  // Returns the value for scalars/strings; arrays return an array of numbers when small, else null.
  value(type, wantArray) {
    if (type === 8) return this.str();
    if (type === 9) {
      const et = this.u32(), count = this.u64();
      if (et === 8) { for (let i = 0; i < count; i++) this.skip(this.u64()); return null; }
      const sz = FIXED[et];
      if (!sz) throw new Error('bad array type');
      if (wantArray && count <= 4096 && sz === 4 && et !== 6) {
        const b = this.read(count * 4), out = [];
        for (let i = 0; i < count; i++) out.push(et === 5 ? b.readInt32LE(i * 4) : b.readUInt32LE(i * 4));
        return out;
      }
      this.skip(count * sz);
      return null;
    }
    const sz = FIXED[type];
    if (!sz) throw new Error('bad value type');
    const b = this.read(sz);
    if (type === 4) return b.readUInt32LE(0);
    if (type === 5) return b.readInt32LE(0);
    if (type === 10) return Number(b.readBigUInt64LE(0));
    if (type === 11) return Number(b.readBigInt64LE(0));
    if (type === 6) return b.readFloatLE(0);
    if (type === 7 || type === 0) return b[0];
    return null;
  }
}

export function readGgufMeta(file) {
  let fd = null;
  try {
    const fileBytes = fs.statSync(file).size;
    fd = fs.openSync(file, 'r');
    const c = new Cursor(fd);
    if (c.read(4).toString('latin1') !== 'GGUF') return null;
    const version = c.u32();
    if (version < 2 || version > 3) return null;
    c.u64(); // tensor count
    const kvCount = c.u64(), kv = {};
    for (let i = 0; i < kvCount; i++) {
      const key = c.str(), type = c.u32();
      kv[key] = c.value(type, key.endsWith('.attention.head_count_kv'));
    }
    const arch = kv['general.architecture'] ?? null;
    const g = s => (arch ? kv[`${arch}.${s}`] : undefined);
    const num = v => (typeof v === 'number' && v > 0 ? v : null);
    const layers = num(g('block_count'));
    const kvh = g('attention.head_count_kv');
    const kvHeads = Array.isArray(kvh) ? num(Math.max(0, ...kvh)) : num(kvh);
    const heads = num(g('attention.head_count')), emb = num(g('embedding_length'));
    const headDim = num(g('attention.key_length')) ?? (heads && emb ? Math.floor(emb / heads) : null);
    const interval = num(g('full_attention_interval'));
    const attnLayers = layers ? (interval ? Math.ceil(layers / interval) : layers) : null;
    return { arch, layers, attnLayers, kvHeads, headDim, ctxLen: num(g('context_length')), fileBytes };
  } catch {
    return null;
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

// KV cache bytes per token for the given cache types; null when the metadata is incomplete.
export function kvBytesPerToken(meta, cacheTypeK = 'f16', cacheTypeV = 'f16') {
  if (!meta || !meta.attnLayers || !meta.kvHeads || !meta.headDim) return null;
  const bk = KV_BYTES[cacheTypeK] ?? 2, bv = KV_BYTES[cacheTypeV] ?? 2;
  return meta.attnLayers * meta.kvHeads * meta.headDim * (bk + bv);
}
