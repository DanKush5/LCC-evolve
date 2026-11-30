// Brief 244: lc stats, wait reasons per ticket, qa U# triage, browse tap, chained detached waves.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as coord from '../bin/coord.mjs';
import * as st from '../bin/stats.mjs';
import * as qa from '../bin/qa.mjs';
import * as kit from '../bin/testkit.mjs';
import { chainPlan } from '../bin/lc.mjs';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcc-')));
const num = id => +String(id).replace(/\D/g, '') || 1;
const e = (id, agent, state, extra = {}) => ({ id, agent, task: id, state, seq: num(id), enq: new Date(1e12 + num(id) * 1000).toISOString(), ...extra });

test('wait reasons: writer cap, fair share, KV, VM, drain hold, its turn', () => {
  const run = n => Array.from({ length: n }, (_, i) => e('r' + (i + 1), 'a', 'running', { started: new Date().toISOString() }));
  assert.equal(coord.ticketWaitReasons([...run(2), e('q3', 'a', 'queued')], { cap: 2, share: 2 })[0].reason, 'writer cap');
  const fs1 = coord.ticketWaitReasons([...run(2), e('q3', 'a', 'queued'), e('q4', 'b', 'queued')], { cap: 4, share: 2 });
  assert.match(fs1.find(t => t.id === 'q3').reason, /fair share/);
  const kv = coord.ticketWaitReasons([...run(1).map(x => ({ ...x, ctx: 9000 })), e('q2', 'a', 'queued')], { cap: 4, share: 4, admit: { reserve: 6000, budget: 12000 } });
  assert.equal(kv[0].reason, 'KV');
  const vm = coord.ticketWaitReasons([e('q1', 'a', 'queued', { kind: 'browser', pool: true })], { cap: 4, share: 4, pst: { reason: 'no ready VM' } });
  assert.match(vm[0].reason, /^VM \(no ready VM\)/);
  assert.equal(coord.reasonClass(vm[0].reason), 'VM wait');
  assert.match(coord.ticketWaitReasons([e('q1', 'a', 'queued')], { cap: 4, share: 4, drain: { reason: 'restart' } })[0].reason, /^drain hold \(restart\)/);
  assert.equal(coord.ticketWaitReasons([e('q1', 'a', 'queued')], { cap: 4, share: 4 })[0].reason, 'its turn');
});

test('lc load text names the reason per queued ticket', () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  const t = Date.now();
  const ents = [{ id: 'r1', pid: process.pid, agent: 'lead-a', task: 't-run', state: 'running', seq: 1, enq: new Date(t).toISOString(), started: new Date(t).toISOString() },
    { id: 'q2', pid: process.pid, agent: 'lead-a', task: 't-wait', state: 'queued', seq: 2, enq: new Date(t).toISOString(), seen: new Date(t).toISOString() }];
  fs.writeFileSync(path.join(home, 'state', 'queue.json'), JSON.stringify({ entries: ents, durations: [] }));
  const l = coord.loadSummary(home, { cap: 1, share: 1, maxAgeMs: 3600e3 });
  assert.match(l.text, /ticket waits: t-wait\[lead-a\] writer cap/);
  assert.equal(l.tickets.length, 1);
});

test('task record, server sample and stats report', () => {
  const rec = st.taskRecord({ task: '/r/.lc/w1/01-a.md', role: 'coder', status: 'OK', seconds: 61.4, tokens: 900, promptTokens: 4000, tps: 31.26, add: 10, del: 2, v3: { haiku: { cost: 0.0123 } } }, { agent: 'lead-a', queueSec: 12.6 });
  assert.deepEqual([rec.agent, rec.wave, rec.task, rec.kind, rec.queueSec, rec.runSec, rec.outcome, rec.lines, rec.haikuUsd, rec.promptTok, rec.genTok], ['lead-a', 'w1', '01-a', 'coder', 13, 61, 'PASS', 12, 0.0123, 4000, 900]);
  assert.equal(st.taskRecord({ task: 'x.md', role: 'browsertest', status: 'ESCALATE' }).kind, 'browser');
  assert.equal(st.taskRecord({ task: 'x.md', role: 'coder', status: 'NO_EDITS' }).lines, 0);
  assert.equal(st.parseMetrics('# HELP\nllamacpp:tokens_predicted_total 500\nllamacpp:predicted_tokens_seconds 20.5\n')['llamacpp:tokens_predicted_total'], 500);
  const t0 = Date.now() - 90000;
  const s1 = st.makeSample({ entries: [], cap: 2, metrics: { 'llamacpp:tokens_predicted_total': 100 }, now: t0 });
  const s2 = st.makeSample({ entries: [e('r1', 'a', 'running'), e('q2', 'a', 'queued')], cap: 2, metrics: { 'llamacpp:tokens_predicted_total': 700 }, prev: s1, now: t0 + 30000 });
  assert.equal(s2.tps, 20); assert.equal(s2.running, 1); assert.deepEqual(s2.reasons, { 'its turn': 1 });
  const S = [{ t: t0, running: 0, queued: 0, cap: 2, tps: 0, reasons: {} }, { t: t0 + 30000, running: 1, queued: 2, cap: 2, tps: 20, reasons: { 'VM wait': 2 } }, { t: t0 + 60000, running: 2, queued: 0, cap: 2, tps: 40, reasons: {} }, { t: t0 + 90000, running: 2, queued: 0, cap: 2, tps: 40, reasons: {} }];
  const T = [{ t: new Date().toISOString(), agent: 'a', role: 'coder', kind: 'coder', outcome: 'PASS', queueSec: 10, runSec: 50, tps: 30, lines: 20, haikuUsd: 0.04, genTok: 900 }, { t: new Date().toISOString(), agent: 'a', role: 'coder', kind: 'coder', outcome: 'ESCALATE', queueSec: 20, runSec: 70, tps: 30, lines: 0, haikuUsd: 0.06, genTok: 500 }];
  const r = st.buildStats(T, S, { cap: 2, by: 'kind' });
  assert.ok(r.idle['no tickets'] > 0 && r.idle['VM wait'] > 0);
  assert.ok(r.util.busySlotShare > 40 && r.util.busySlotShare < 100);
  assert.equal(r.groups.coder.n, 2); assert.equal(r.groups.coder.passPct, 50); assert.equal(r.groups.coder.failPct, 50);
  assert.equal(r.totals.usdPerLine, 0.005);
  assert.match(st.formatStats(r, 0), /Claude cost per landed local line: \$0\.0050/);
  assert.equal(Object.keys(st.buildStats(T, S, { by: 'agent' }).groups)[0], 'a');
  assert.ok(Math.abs(Date.now() - st.parseSince('2h') - 7200e3) < 2000);
  const home = tmp(), f = st.logFiles(home).tasks;
  st.appendJsonl(f, rec); st.appendJsonl(f, rec);
  assert.equal(st.readJsonl(f).length, 2);
});

test('qa: tester ids U# are promoted to an F# or set invalid', () => {
  const root = tmp(), out = []; const log = m => out.push(m);
  const ur = qa.unparsedFile(root);
  fs.mkdirSync(path.dirname(ur), { recursive: true });
  fs.writeFileSync(ur, [{ id: 'U1', kind: 'finding', reason: 'missing [kind]', line: 'FINDING: [high] panel - overlaps - evidence: shot', task: 't', agent: 'tester', status: 'open' }, { id: 'U2', kind: 'finding', reason: 'x', line: 'FINDING: bad', task: 't', agent: 'tester', status: 'open' }].map(r => JSON.stringify(r)).join('\n') + '\n');
  assert.equal(qa.unparsedTriage('U1', { promote: true }, { root, log }), 1, 'does not parse as is');
  assert.match(out.pop(), /--promote --as/);
  assert.equal(qa.unparsedTriage('u1', { promote: true, as: 'FINDING: [high][ui] panel — overlaps — evidence: shot' }, { root, agent: 'lead', log }), 0);
  assert.match(out.pop(), /U1 promoted -> .*F\d+/);
  const rows = fs.readFileSync(ur, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(rows[0].status, 'promoted'); assert.match(rows[0].promotedTo, /^F\d+$/);
  assert.equal(fs.readFileSync(qa.findingsFile(root), 'utf8').trim().split('\n').length, 1);
  assert.equal(qa.unparsedTriage('U2', { invalid: true, note: 'noise' }, { root, log }), 0);
  assert.equal(JSON.parse(fs.readFileSync(ur, 'utf8').trim().split('\n')[1]).status, 'invalid');
  assert.equal(qa.unparsedTriage('U9', {}, { root, log }), 1); assert.match(out.pop(), /no tester id U9/);
  assert.equal(qa.unparsedTriage('U2', { set: 'fixed' }, { root, log }), 1);
});

test('browse tap step: CDP touch events (touchStart + touchEnd), mouse click when touch:false', async () => {
  assert.ok(kit.STEP_KEYS.includes('tap'));
  assert.throws(() => kit.tapPoint({ tap: { x: 'a' } }), /tap needs numeric/);
  const calls = [];
  const page = { createCDPSession: async () => ({ send: async (m, p) => { calls.push([m, p]); }, detach: async () => {} }), mouse: { click: async (x, y) => calls.push(['click', x, y]) } };
  await kit.cdpTap(page, { tap: { x: 120, y: 340 }, touch: true });
  assert.deepEqual(calls.map(c => c[0]), ['Emulation.setTouchEmulationEnabled', 'Input.dispatchTouchEvent', 'Input.dispatchTouchEvent']);
  assert.equal(calls[1][1].type, 'touchStart'); assert.deepEqual(calls[1][1].touchPoints[0], { x: 120, y: 340, id: 1 }); assert.equal(calls[2][1].type, 'touchEnd');
  calls.length = 0; await kit.cdpTap(page, { tap: { x: 5, y: 6 }, touch: false });
  assert.deepEqual(calls, [['click', 5, 6]]);
});

test('chained detached waves: every wave is submitted --detach before the parent returns', () => {
  const p = chainPlan(['run', 'w1', 'w2', '--chain', '--detach', '--agent', 'lead-x', '--review', '--settle'], ['w1', 'w2']);
  assert.equal(p.detach, true);
  assert.deepEqual(p.children.map(c => c.argv), [['run', 'w1', '--detach', '--agent', 'lead-x', '--review', '--settle'], ['run', 'w2', '--detach', '--agent', 'lead-x', '--review', '--settle']]);
  const q = chainPlan(['run', '--chain', 'w1', 'w2'], ['w1', 'w2']);
  assert.equal(q.detach, false); assert.ok(!q.children[0].argv.includes('--chain'));
  assert.deepEqual(chainPlan(['run', 'w1', 'w2', '--chain', '--agent', 'w1'], ['w1', 'w2']).children[1].argv, ['run', 'w2', '--agent', 'w1']);
});
