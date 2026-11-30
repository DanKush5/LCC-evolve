// Evaluate bin/callclass.mjs against test/fixtures/classifier-labels.json using local transcripts (skipped when absent).
import fs from 'node:fs';
import { callsFromRows, classifyCalls, sessionCwd } from '../../bin/callclass.mjs';
import { findTranscript } from '../../bin/chatlog.mjs';

export function evaluate(labelsFile) {
  const fx = JSON.parse(fs.readFileSync(labelsFile, 'utf8'));
  const rows = [], missing = [], confusion = {};
  for (const [chat, ls] of Object.entries(fx.labels)) {
    const f = findTranscript(chat, { prefix: true });
    if (!f) { missing.push(chat); continue; }
    const parsed = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const calls = callsFromRows(parsed), cls = classifyCalls(calls, { cwd: sessionCwd(parsed) });
    calls.forEach((c, i) => {
      const want = ls[c.id.slice(-6)]; if (!want) return;
      const got = ['read-project-source', 'read-tool-source', 'poll', 'edit-via-shell'].includes(cls[i]) ? cls[i] : 'other';
      (confusion[want] ||= {})[got] = (confusion[want][got] || 0) + 1;
      rows.push({ chat, id: c.id.slice(-6), want, got });
    });
  }
  const classes = ['read-project-source', 'read-tool-source', 'poll', 'edit-via-shell'];
  const stat = {};
  for (const k of classes) {
    const tp = rows.filter(r => r.want === k && r.got === k).length, pred = rows.filter(r => r.got === k).length, act = rows.filter(r => r.want === k).length;
    stat[k] = { tp, predicted: pred, actual: act, precision: pred ? tp / pred : 1, recall: act ? tp / act : 1 };
  }
  return { rows, missing, confusion, stat, labelled: rows.length };
}
