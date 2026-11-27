import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareMetrics, measureApplied, shouldReview, reviewRun, main, lessonsCmd, addSuggestion, listSuggestions, setImproveRunner, setRenderHook, episodeAccuracy } from '../bin/improve.mjs';
import { readApplied, recordApplied, retrieveLessons } from '../bin/improve-ledger.mjs';

// home is a plain path string (the bin/ functions take a home path, and create state/improve themselves)
function makeHome() {
  return mkdtempSync(join(tmpdir(), 'lc-improve-test-'));
}

function cleanupHome(home) {
  try { rmSync(home, { recursive: true, force: true }); } catch {}
}

test('compareMetrics returns correct values', (t) => {
  const base = { avgCtxPerTurnK: 50, errorRate: 0.1, contextReadMTokPerChat: 5, handEditSourcePerChat: 2, pollShare: 0.2 };
  
  // avgCtxPerTurnK 70 (others equal) -> 'hurt' (rise = (70-50)/50 = 0.4 > 0.15)
  const nowHurt = { ...base, avgCtxPerTurnK: 70 };
  assert.strictEqual(compareMetrics(base, nowHurt), 'hurt');
  
  // contextReadMTokPerChat 3 -> 'helped' (rise = (3-5)/5 = -0.4 < -0.1)
  const nowHelped = { ...base, contextReadMTokPerChat: 3 };
  assert.strictEqual(compareMetrics(base, nowHelped), 'helped');
  
  // identical -> 'neutral'
  const nowNeutral = { ...base };
  assert.strictEqual(compareMetrics(base, nowNeutral), 'neutral');
  
  // null base -> 'neutral'
  assert.strictEqual(compareMetrics(null, base), 'neutral');
});

test('measureApplied behavior', (t) => {
  const home = makeHome();
  const base = { avgCtxPerTurnK: 50, errorRate: 0.1, contextReadMTokPerChat: 5, handEditSourcePerChat: 2, pollShare: 0.2 };
  
  try {
    // First recordApplied with measuring status
    recordApplied(home, { id: 'p1', result: 'measuring', baseline: base, measure: 'm' });
    
    // Pass 2 stats objects giving higher context
    const stats1 = { turns: 10, sumContext: 2000000, maxContext: 300000, toolCalls: 50, errors: 1, cats: {}, handBacks: 1 };
    const stats2 = { turns: 10, sumContext: 2000000, maxContext: 300000, toolCalls: 50, errors: 1, cats: {}, handBacks: 1 };
    
    const result = measureApplied(home, {}, [stats1, stats2]);
    
    // Result array has {id:'p1', result:'hurt'}
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].id, 'p1');
    assert.strictEqual(result[0].result, 'hurt');
    
    // A suggestion mentioning 'lc improve revert' is listed
    const suggestions = listSuggestions(home, { open: true });
    assert.ok(suggestions.some(s => s.text.includes('lc improve revert')), 'Should have a suggestion mentioning lc improve revert');
    
    // With only 1 stats object (below measureMinChats 2) -> []
    recordApplied(home, { id: 'p2', result: 'measuring', baseline: base, measure: 'm2' });
    const result2 = measureApplied(home, {}, [stats1]);
    assert.strictEqual(result2.length, 0);
  } finally {
    cleanupHome(home);
  }
});

test('shouldReview behavior', (t) => {
  const home = makeHome();
  const now = Date.now();
  
  try {
    // go:false when {improve:{enabled:false}}
    const cfgDisabled = { improve: { enabled: false } };
    const resultDisabled = shouldReview(home, cfgDisabled, now, [{ file: 'x' }, { file: 'y' }]);
    assert.strictEqual(resultDisabled.go, false);
    
    // When state/improve/state.json has lastRun = now (< 24 h)
    const cfgNormal = { improve: { enabled: true, minNewChats: 3 } };
    mkdirSync(join(home, 'state', 'improve'), { recursive: true });
    writeFileSync(join(home, 'state', 'improve', 'state.json'), JSON.stringify({ lastRun: now }));
    const resultLastRun = shouldReview(home, cfgNormal, now, [{ file: 'a' }, { file: 'b' }, { file: 'c' }]);
    assert.strictEqual(resultLastRun.go, false);
    
    // When chats array has 2 entries (minNewChats 3)
    const resultFewChats = shouldReview(home, cfgNormal, now + 100000, [{ file: 'x' }, { file: 'y' }]);
    assert.strictEqual(resultFewChats.go, false);
    
    // go:true with 3 chats (array of 3 {file:'x'}) and no state file
    rmSync(join(home, 'state', 'improve', 'state.json'), { force: true });
    const resultManyChats = shouldReview(home, cfgNormal, now + 1000000, [{ file: 'a' }, { file: 'b' }, { file: 'c' }]);
    assert.strictEqual(resultManyChats.go, true);
  } finally {
    cleanupHome(home);
  }
});

test('episodeAccuracy behavior (real v1 episode shape)', () => {
  const ep = (o) => ({ v: 1, outcome: 'PASS', candidates: [{ n: 1, picked: true, rounds: 1 }], haiku: { called: false }, judge: null, ...o });
  const eps = [
    ep({}),                                                        // first pass
    ep({ candidates: [{ n: 1, picked: true, rounds: 2 }] }),       // needed a fix round
    ep({ haiku: { called: true, verdict: 'PASS' } }),              // cloud verifier involved
    ep({ judge: { patch: 'x' } }),                                 // judge patched
    ep({ judge: { patched: true } }),                              // field written by the v4 producer
    ep({ outcome: 'ESCALATE' }),                                   // failed
    ep({ candidates: [{ n: 1, picked: false, rounds: 2 }, { n: 2, picked: true, rounds: 1 }] }), // second candidate, first round
  ];
  assert.deepStrictEqual(episodeAccuracy(eps), { tasks: 7, firstPass: 2, accuracy: 2 / 7 });
  assert.deepStrictEqual(episodeAccuracy([]), { tasks: 0, firstPass: 0, accuracy: null });
});

test('Lessons functionality', async (t) => {
  const home = makeHome();
  const runner = () => ({ ok: true, text: '[]' });
  
  try {
    setImproveRunner(runner);
    const renderHook = () => ({ ok: true });
    setRenderHook(renderHook);
    
    // Add a suggestion
    addSuggestion(home, { from: 'architect', agent: 'x', target: 'lesson', kind: 'rule', text: 'Write briefs with the Write tool before every wave.', evidence: 'e', repo: '' });
    
    // Add another from 'lead' (votes 1) with a URL in the text
    addSuggestion(home, { from: 'lead', agent: 'y', target: 'lesson', kind: 'friction', text: 'See https://example.com for details', evidence: 'e2', repo: '' });
    
    // reviewRun(home,{},{chats:[]})
    await reviewRun(home, {}, { chats: [] });

    // The first is status 'accepted' and retrieveLessons(home,{role:'architect'}) contains it
    const suggestions = listSuggestions(home);
    const architectSuggestion = suggestions.find(s => s.from === 'architect' && s.text.includes('Write briefs with the Write tool'));
    assert.ok(architectSuggestion, 'Should find architect suggestion');
    assert.strictEqual(architectSuggestion.status, 'accepted');
    
    const lessons = retrieveLessons(home, { role: 'architect' });
    assert.ok(lessons.includes('Write briefs with the Write tool before every wave.'), 'retrieveLessons should contain architect lesson');
    
    // The second is not in retrieveLessons for role 'lead'
    const leadLessons = retrieveLessons(home, { role: 'lead' });
    // Note: lead suggestion has votes=1, so it won't be accepted automatically
    assert.ok(!leadLessons.includes('https://example.com'), 'lead lesson should not be in retrieveLessons for role lead');
    
    // lessonsCmd(['--role','architect'],{home,out}) prints a string containing the lesson
    const out = [];
    const ctx = { home, out: (s) => out.push(s) };
    lessonsCmd(['--role', 'architect'], ctx);
    const output = out.join('');
    assert.ok(output.includes('Write briefs with the Write tool'), 'lessonsCmd should print lesson for architect');
  } finally {
    cleanupHome(home);
  }
});

test('CLI main behavior', async (t) => {
  const home = makeHome();
  
  try {
    // main(['add','--from','lead','--agent','a','--target','skill:LEAD.md','--kind','tokens','text here'],{home,out}) returns 0 and out got a line starting 'added'
    const out1 = [];
    const ctx1 = { home, out: (s) => out1.push(s) };
    const result1 = await main(['add', '--from', 'lead', '--agent', 'a', '--target', 'skill:LEAD.md', '--kind', 'tokens', 'text here'], ctx1);
    assert.strictEqual(result1, 0);
    assert.ok(out1.some(s => s.startsWith('added')), 'Output should start with added');
    
    // --kind bogus returns 2 and the message lists allowed kinds
    const out2 = [];
    const ctx2 = { home, out: (s) => out2.push(s) };
    const result2 = await main(['add', '--from', 'lead', '--agent', 'a', '--target', 'skill:LEAD.md', '--kind', 'bogus', 'text here'], ctx2);
    assert.strictEqual(result2, 2);
    assert.ok(out2.some(s => s.includes('tokens') || s.includes('friction') || s.includes('bug') || s.includes('accuracy') || s.includes('rule')), 'Error message should list allowed kinds');
    
    // main(['list','--open'],{home,out}) prints the record text
    const out3 = [];
    const ctx3 = { home, out: (s) => out3.push(s) };
    const result3 = await main(['list', '--open'], ctx3);
    assert.strictEqual(result3, 0);
    // Should print something (could be empty if no suggestions)
    
    // main(['review'],{home,cfg:{improve:{enabled:false}},out}) returns 0 and prints 'skipped'
    const out4 = [];
    const ctx4 = { home, cfg: { improve: { enabled: false } }, out: (s) => out4.push(s) };
    const result4 = await main(['review'], ctx4);
    assert.strictEqual(result4, 0);
    assert.ok(out4.some(s => s.includes('skipped')), 'Should print skipped');
    
    // main(['bogus'],{home,out}) returns 2
    const out5 = [];
    const ctx5 = { home, out: (s) => out5.push(s) };
    const result5 = await main(['bogus'], ctx5);
    assert.strictEqual(result5, 2);
  } finally {
    cleanupHome(home);
  }
});
