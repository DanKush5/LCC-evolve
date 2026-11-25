// Test for bin/gguf.mjs (readGgufMeta and kvBytesPerToken)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Buffer } from 'node:buffer';

import { readGgufMeta, kvBytesPerToken } from '../bin/gguf.mjs';

const tmpdir = os.tmpdir();

// Synthetic GGUF builders (format per bin/gguf.mjs):
// header: "GGUF" + u32 version(3) + u64 tensorCount(0) + u64 kvCount
// kv:     u64 keyLen + key bytes + u32 valueType + value
// string: u64 len + bytes; array: u32 elemType + u64 count + items

function u32b(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }
function u64b(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
function strb(s) { const d = Buffer.from(s, 'utf8'); return Buffer.concat([u64b(d.length), d]); }
function kvBuf(key, type, valueBuf) { return Buffer.concat([strb(key), u32b(type), valueBuf]); }
function kvStr(key, v) { return kvBuf(key, 8, strb(v)); }
function kvU32(key, v) { return kvBuf(key, 4, u32b(v)); }
function kvArrU32(key, arr) { return kvBuf(key, 9, Buffer.concat([u32b(4), u64b(arr.length), ...arr.map(v => u32b(v))])); }
function kvArrStr(key, arr) { return kvBuf(key, 9, Buffer.concat([u32b(8), u64b(arr.length), ...arr.map(s => strb(s))])); }

function buildGGUF(kv) {
  const entries = Object.entries(kv).map(([k, v]) => {
    if (Array.isArray(v)) return v.every(x => typeof x === 'string') ? kvArrStr(k, v) : kvArrU32(k, v);
    if (typeof v === 'string') return kvStr(k, v);
    return kvU32(k, v);
  });
  const header = Buffer.concat([Buffer.from('GGUF', 'latin1'), u32b(3), u64b(0), u64b(entries.length)]);
  return Buffer.concat([header, ...entries]);
}

function cleanup(p) {
  try { fs.unlinkSync(p); } catch { /* ignore */ }
}

test('readGgufMeta - case (a) llama with string-array key', () => {
  const tmpPath = path.join(tmpdir, 'gguf-test-a.gguf');
  try {
    const kv = {
      'tokenizer.ggml.tokens': ['<BOS>', '<EOS>', '<PAD>'],
      'tokenizer.ggml.sizes': [1, 1, 1],
      'general.architecture': 'llama',
      'llama.block_count': 32,
      'llama.attention.head_count': 32,
      'llama.attention.head_count_kv': 8,
      'llama.embedding_length': 4096,
      'llama.context_length': 8192
    };
    const buf = buildGGUF(kv);
    fs.writeFileSync(tmpPath, buf);
    const meta = readGgufMeta(tmpPath);
    assert.equal(meta.arch, 'llama');
    assert.equal(meta.layers, 32);
    assert.equal(meta.kvHeads, 8);
    assert.equal(meta.headDim, 128); // 4096 / 32
    assert.equal(meta.ctxLen, 8192);
    assert.equal(meta.attnLayers, 32);
    assert.equal(meta.fileBytes, buf.length);
    assert.equal(kvBytesPerToken(meta, 'f16', 'f16'), 32 * 8 * 128 * 4);
  } finally {
    cleanup(tmpPath);
  }
});

test('readGgufMeta - case (b) head_count_kv as u32 array [0,8,8,0]', () => {
  const tmpPath = path.join(tmpdir, 'gguf-test-b.gguf');
  try {
    const kv = {
      'general.architecture': 'llama',
      'llama.block_count': 16,
      'llama.attention.head_count': 32,
      'llama.attention.head_count_kv': [0, 8, 8, 0],
      'llama.embedding_length': 2048,
      'llama.context_length': 4096
    };
    fs.writeFileSync(tmpPath, buildGGUF(kv));
    const meta = readGgufMeta(tmpPath);
    assert.equal(meta.kvHeads, 8); // max non-zero of [0,8,8,0]
  } finally {
    cleanup(tmpPath);
  }
});

test('readGgufMeta - case (c) qwen35 hybrid attn with full_attention_interval', () => {
  const tmpPath = path.join(tmpdir, 'gguf-test-c.gguf');
  try {
    const kv = {
      'general.architecture': 'qwen35',
      'qwen35.block_count': 32,
      'qwen35.full_attention_interval': 4,
      'qwen35.embedding_length': 4096,
      'qwen35.context_length': 8192
    };
    fs.writeFileSync(tmpPath, buildGGUF(kv));
    const meta = readGgufMeta(tmpPath);
    assert.equal(meta.attnLayers, 8); // ceil(32/4)
  } finally {
    cleanup(tmpPath);
  }
});

test('readGgufMeta - case (d) text file returns null', () => {
  const tmpPath = path.join(tmpdir, 'not-a-gguf.txt');
  try {
    fs.writeFileSync(tmpPath, 'This is not a GGUF file');
    assert.equal(readGgufMeta(tmpPath), null);
  } finally {
    cleanup(tmpPath);
  }
});

test('readGgufMeta - case (e) truncated header returns null', () => {
  const tmpPath = path.join(tmpdir, 'truncated.gguf');
  try {
    fs.writeFileSync(tmpPath, Buffer.from('GGUF', 'latin1'));
    assert.equal(readGgufMeta(tmpPath), null);
  } finally {
    cleanup(tmpPath);
  }
});

test('readGgufMeta - case (f) q8_0 for K and V', () => {
  const tmpPath = path.join(tmpdir, 'gguf-test-f.gguf');
  try {
    const kv = {
      'general.architecture': 'llama',
      'llama.block_count': 16,
      'llama.attention.head_count': 32,
      'llama.attention.head_count_kv': 8,
      'llama.embedding_length': 2048,
      'llama.context_length': 4096
    };
    fs.writeFileSync(tmpPath, buildGGUF(kv));
    const meta = readGgufMeta(tmpPath);
    // headDim = 2048/32 = 64; attnLayers = 16; q8_0 = 34/32 bytes per element for K and V
    // bytesPerToken = 16 * 8 * 64 * (34/32 + 34/32) = 16 * 8 * 64 * 2.125 = 17408
    assert.equal(meta.headDim, 64);
    assert.equal(kvBytesPerToken(meta, 'q8_0', 'q8_0'), 17408);
  } finally {
    cleanup(tmpPath);
  }
});

test('readGgufMeta - case (g) missing file returns null', () => {
  assert.equal(readGgufMeta('/nonexistent/path/to/file.gguf'), null);
});
