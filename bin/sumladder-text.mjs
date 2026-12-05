// sumladder-text.mjs — sentence and token helpers
// Pure ESM: no imports, no I/O.

const isAnchor = (w) => /^\{[a-z]+:[^{}]+\}$/.test(w);
const tickCount = (w) => (w.match(/`/g) || []).length;

// Split on . ! ? followed by whitespace/end, and on newlines and bullet markers.
// Never splits inside a backticked span (tracked across words) or an anchor
// token; dotted names and file names contain no whitespace so are never cut.
export function splitSentences(text) {
  const out = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*[-*+]\s+/, '');
    let cur = [];
    let open = false;
    for (const w of line.split(/\s+/)) {
      if (!w) continue;
      cur.push(w);
      if (tickCount(w) % 2 === 1) open = !open;
      if (!open && !isAnchor(w) && /[.!?]$/.test(w)) {
        out.push(cur.join(' '));
        cur = [];
      }
    }
    if (cur.length) out.push(cur.join(' '));
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

const PATH_RE = /\/|\.(ts|tsx|js|mjs|md|json)$/;
const DOTTED_RE = /^[A-Za-z_]\w*(\.\w+)+$/;
const CAMEL_RE = /^[A-Z]?[a-z]+(?:[A-Z][A-Za-z0-9]*)+$/;
const SNAKE_RE = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/;
const NUM_UNIT_RE = /^\d+(\.\d+)?(%|ms|s|KB|MB|GB|px|lines?)$/;
const UNITS = /^(KB|MB|GB|ms|lines?|%)$/;

// Identifier-like tokens, excluding anchor tokens. Backticked spans lose their
// backticks. Numbers are returned only with units ("40ms", "12 KB", "15%").
export function idTokens(sentence) {
  const out = [];
  for (const m of sentence.matchAll(/`([^`]+)`/g)) out.push(m[1]);
  const rest = sentence.replace(/`[^`]*`/g, ' ').replace(/\{[a-z]+:[^{}]*\}/g, ' ');
  const words = rest
    .split(/\s+/)
    .map((w) => w.replace(/^[("']+|[)"',;:.!?]+$/g, ''))
    .filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (NUM_UNIT_RE.test(w)) out.push(w);
    else if (/^\d+(\.\d+)?$/.test(w) && UNITS.test(words[i + 1] || '')) {
      out.push(`${w} ${words[i + 1]}`);
      i++;
    } else if (PATH_RE.test(w) || DOTTED_RE.test(w) || CAMEL_RE.test(w) || SNAKE_RE.test(w)) {
      out.push(w);
    }
  }
  return out;
}

// Keep whole leading sentences while total words <= n; if the first sentence
// alone exceeds n, cut it to n words.
export function capWords(text, n) {
  if (!Number.isFinite(n) || n < 1) return text;
  const sentences = splitSentences(text);
  if (sentences.length === 0) return '';
  const wc = (s) => s.split(/\s+/).filter(Boolean).length;
  const kept = [];
  let total = 0;
  for (const s of sentences) {
    const c = wc(s);
    if (total + c > n) break;
    kept.push(s);
    total += c;
  }
  if (kept.length) return kept.join(' ');
  return sentences[0].split(/\s+/).slice(0, n).join(' ');
}
