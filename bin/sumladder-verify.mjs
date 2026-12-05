// sumladder-verify.mjs — note & gist verifier
import { splitSentences, idTokens, capWords } from './sumladder-text.mjs';

// Anchor token shape: {fn:NAME} / {sym:NAME} / {sec:NAME}
const ANCHOR_RE = /\{(?:fn|sym|sec):([^}]+)\}/;

const isAnchorToken = (tok) => typeof tok === 'object' && tok !== null &&
  typeof tok.fn === 'string' && typeof tok.sec === 'string' &&
  (tok.sym === undefined || typeof tok.sym === 'string');

const sentenceIdTokens = (sentence) => idTokens(sentence);

export function verifyNote(prose, { sectionText, sk }) {
  const dropped = [];
  const flagged = [];
  const anchorsBad = [];
  const kept = [];
  const sections = sk.sections || [];

  const validAnchors = new Set();
  const symbolsByName = new Map();
  for (const s of sections) {
    validAnchors.add(s.name);
    for (const sym of s.symbols || []) {
      validAnchors.add(sym.name);
      symbolsByName.set(sym.name, sym);
    }
  }

  for (const sentence of splitSentences(prose)) {
    const toks = sentenceIdTokens(sentence);
    const m = ANCHOR_RE.exec(sentence);
    const name = m ? m[1].trim() : null;

    // 1. anchor with unknown NAME -> dropped
    if (m && !validAnchors.has(name)) {
      dropped.push({ sentence, reason: 'unknown anchor' });
      anchorsBad.push(toks.find(isAnchorToken) ?? m[0]);
      continue;
    }

    // 2. any idToken not a case-sensitive substring of sectionText -> dropped
    const bad = toks.find((t) => typeof t === 'string' && !sectionText.includes(t));
    if (bad !== undefined) {
      dropped.push({ sentence, reason: `unknown token ${bad}` });
      continue;
    }

    // 3. contradiction with skeleton -> flagged (neither kept nor dropped)
    const sym = m ? symbolsByName.get(name) : undefined;
    if (sym) {
      const exportedPhrase = /\bexport(?:s|ed)?\b/i.test(sentence);
      const pm = /\btakes\s+(\d+)\s+(?:arguments?|args?|params?|parameters?)/i.exec(sentence);
      if (exportedPhrase && sym.exported === false) {
        flagged.push({ sentence, reason: 'says exported but symbol is not exported' });
        continue;
      }
      const internalPhrase = /\b(?:internal|private|not exported|unexported)\b/i.test(sentence);
      if (internalPhrase && sym.exported === true) {
        flagged.push({ sentence, reason: 'says internal/private/not exported but symbol is exported' });
        continue;
      }
      if (pm && sym.params != null && !['', 'n', 'any'].includes(String(sym.params)) &&
          Number(sym.params) !== Number(pm[1])) {
        flagged.push({ sentence, reason: `says takes ${pm[1]} but symbol.params is ${sym.params}` });
        continue;
      }
    }

    kept.push(sentence);
  }

  const text = kept.join(' ');
  return { text, kept, dropped, flagged, anchorsBad };
}

export function verifyGist(line, text, rel) {
  const sentences = splitSentences(line);
  const dropped = [];
  const survivors = [];
  let ok = false;

  for (const sentence of sentences) {
    const unknown = sentenceIdTokens(sentence).some(
      (tok) => typeof tok === 'string' && !text.includes(tok) && !rel.includes(tok));
    if (unknown) {
      dropped.push(sentence);
    } else {
      survivors.push(sentence);
      ok = true;
    }
  }

  return { text: capWords(survivors.join(' '), 40), dropped, ok };
}

export { capWords, splitSentences, idTokens } from './sumladder-text.mjs';
