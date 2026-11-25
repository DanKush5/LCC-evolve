import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DISTILL_DEFAULTS, distillCfg, validCategory, decide, baselineBand, finalBand, acceptHeldout, categoryStats, skillFile, lessonsOf, retireLessons, markNotLocal, isNotLocal, clearNotLocal, routingText, notLocalLine, readRouting, checkBench } from '../bin/improve-distill.mjs';
import { addLesson, addSuggestion, retrieveLessons, improveDir } from '../bin/improve-ledger.mjs';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-distill-')));
const cleanup = (home) => { fs.rmSync(home, { recursive: true, force: true }); };
// JSONL rows; numeric `at` becomes ISO like the ledger writes it (categoryStats parses it with Date.parse)
const jsonl = rows => rows.map(r => JSON.stringify(typeof r.at === 'number' ? { ...r, at: new Date(r.at).toISOString() } : r)).join('\n') + '\n';
const readRows = f => fs.readFileSync(f, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));

test('DISTILL_DEFAULTS thresholds', () => {
  // (a) stats {testing:{tasks:10,failRate:0.4,lessons:0,suggestions:0}} -> action 'newskill' when skillFor returns null, 'distill' when it returns a file
  assert.deepEqual(decide({
    stats: { testing: { tasks: 10, failRate: 0.4, lessons: 0, suggestions: 0 } },
    skillFor: () => null
  }).action, 'newskill');

  assert.deepEqual(decide({
    stats: { testing: { tasks: 10, failRate: 0.4, lessons: 0, suggestions: 0 } },
    skillFor: () => 'skill/local-coder/ref/TESTING.md'
  }).action, 'distill');

  // (b) failRate 0.2, tasks 10, lessons 0 -> none
  assert.deepEqual(decide({
    stats: { testing: { tasks: 10, failRate: 0.2, lessons: 0, suggestions: 0 } },
    skillFor: () => null
  }).action, 'none');

  // (c) failRate 0.5 but tasks 3 (< minTasks 5) -> none
  assert.deepEqual(decide({
    stats: { testing: { tasks: 3, failRate: 0.5, lessons: 0, suggestions: 0 } },
    skillFor: () => null
  }).action, 'none');

  // (d) lessons 3 + suggestions 2 (=5) with tasks 0 -> candidate
  assert.deepEqual(decide({
    stats: { testing: { tasks: 0, failRate: 0.5, lessons: 3, suggestions: 2 } },
    skillFor: () => null
  }).action, 'newskill');

  // (e) two categories in stats: higher failRate wins
  const multi = decide({
    stats: { a: { tasks: 10, failRate: 0.4, lessons: 0, suggestions: 0 }, b: { tasks: 10, failRate: 0.8, lessons: 0, suggestions: 0 } },
    skillFor: () => null
  });
  assert.equal(multi.action, 'newskill');
  assert.equal(multi.category, 'b');

  // (f) category in routing.notLocal is skipped
  assert.deepEqual(decide({
    stats: { ui: { tasks: 10, failRate: 0.4, lessons: 0, suggestions: 0 } },
    routing: { notLocal: { ui: {} } },
    skillFor: () => null
  }).action, 'none');

  // (g) state.lastRun = now - 1h -> none with why mentioning "last distill run"; lastRun = now - 25h -> allowed
  const now = Date.now();
  const oneHourAgo = now - 60 * 60 * 1000;
  const twentyFiveHoursAgo = now - 25 * 60 * 60 * 1000;

  assert.deepEqual(decide({
    stats: { testing: { tasks: 10, failRate: 0.4, lessons: 0, suggestions: 0 } },
    state: { lastRun: oneHourAgo },
    skillFor: () => null
  }).action, 'none');

  assert.match(decide({
    stats: { testing: { tasks: 10, failRate: 0.4, lessons: 0, suggestions: 0 } },
    state: { lastRun: twentyFiveHoursAgo },
    skillFor: () => null
  }).why, /fail rate/);

  // (h) state.categories[cat].at = now-2 days -> skipped (re-probe weekly); 8 days -> allowed
  const twoDaysAgo = now - 2 * 24 * 60 * 60 * 1000;
  const eightDaysAgo = now - 8 * 24 * 60 * 60 * 1000;

  assert.deepEqual(decide({
    stats: { testing: { tasks: 10, failRate: 0.4, lessons: 0, suggestions: 0 } },
    state: { categories: { testing: { at: twoDaysAgo } } },
    skillFor: () => null
  }).action, 'none');

  assert.deepEqual(decide({
    stats: { testing: { tasks: 10, failRate: 0.4, lessons: 0, suggestions: 0 } },
    state: { categories: { testing: { at: eightDaysAgo } } },
    skillFor: () => null
  }).action, 'newskill');

  // (i) ic.enabled false -> none
  assert.deepEqual(decide({
    stats: { testing: { tasks: 10, failRate: 0.4, lessons: 0, suggestions: 0 } },
    ic: { enabled: false },
    skillFor: () => null
  }).action, 'none');
});

test('bands', () => {
  // baselineBand
  assert.equal(baselineBand(0.95), 'noop');
  assert.equal(baselineBand(0.9), 'loop');
  assert.equal(baselineBand(0.5), 'loop');

  // finalBand
  assert.equal(finalBand(0.2), 'notLocal');
  assert.equal(finalBand(0.25), 'ok');

  // acceptHeldout
  assert.equal(acceptHeldout(0.5, 0.75), true);
  assert.equal(acceptHeldout(0.5, 0.5), false);
  assert.equal(acceptHeldout(0.5, 0.25), false);
});

test('checkBench', () => {
  // valid 8 tasks (4 train/4 heldout, ids a1..a8, brief+check strings) -> []
  const validTasks = [
    { id: 'a1', split: 'train', brief: 'brief 1', check: 'check 1' },
    { id: 'a2', split: 'train', brief: 'brief 2', check: 'check 2' },
    { id: 'a3', split: 'train', brief: 'brief 3', check: 'check 3' },
    { id: 'a4', split: 'train', brief: 'brief 4', check: 'check 4' },
    { id: 'a5', split: 'heldout', brief: 'brief 5', check: 'check 5' },
    { id: 'a6', split: 'heldout', brief: 'brief 6', check: 'check 6' },
    { id: 'a7', split: 'heldout', brief: 'brief 7', check: 'check 7' },
    { id: 'a8', split: 'heldout', brief: 'brief 8', check: 'check 8' },
  ];
  assert.deepEqual(checkBench(validTasks), []);

  // 7 tasks -> non-empty
  const sevenTasks = validTasks.slice(0, 7);
  const result = checkBench(sevenTasks);
  assert.ok(result.length > 0);

  // 5 train/3 heldout -> non-empty
  const unbalancedTasks = [
    { id: 'a1', split: 'train', brief: 'brief 1', check: 'check 1' },
    { id: 'a2', split: 'train', brief: 'brief 2', check: 'check 2' },
    { id: 'a3', split: 'train', brief: 'brief 3', check: 'check 3' },
    { id: 'a4', split: 'train', brief: 'brief 4', check: 'check 4' },
    { id: 'a5', split: 'train', brief: 'brief 5', check: 'check 5' },
    { id: 'a6', split: 'heldout', brief: 'brief 6', check: 'check 6' },
    { id: 'a7', split: 'heldout', brief: 'brief 7', check: 'check 7' },
  ];
  const result2 = checkBench(unbalancedTasks);
  assert.ok(result2.length > 0);

  // duplicate id -> non-empty
  const duplicateTasks = [
    { id: 'a1', split: 'train', brief: 'brief 1', check: 'check 1' },
    { id: 'a1', split: 'heldout', brief: 'brief 2', check: 'check 2' },
  ];
  const result3 = checkBench(duplicateTasks);
  assert.ok(result3.length > 0);

  // missing check -> non-empty
  const missingCheckTasks = [
    { id: 'a1', split: 'train', brief: 'brief 1' },
  ];
  const result4 = checkBench(missingCheckTasks);
  assert.ok(result4.length > 0);

  // id with path chars '../x' -> non-empty
  const pathTask = [
    { id: '../x', split: 'train', brief: 'brief 1', check: 'check 1' },
  ];
  const result5 = checkBench(pathTask);
  assert.ok(result5.length > 0);
});

test('categoryStats', (t) => {
  const home = tmp();
  const now = Date.now();
  const windowDays = 30;
  const windowMs = windowDays * 24 * 60 * 60 * 1000;

  const lessonsPath = path.join(improveDir(home), 'lessons.jsonl');
  const suggestionsPath = path.join(improveDir(home), 'suggestions.jsonl');

  // Write lessons
  fs.writeFileSync(lessonsPath, jsonl([
    { id: 'l1', role: 'lead', text: 'Lesson 1', category: 'testing', topic: 'x', evidence: '', at: now - 1000 },
    { id: 'l2', role: 'lead', text: 'Lesson 2', category: 'testing', topic: 'y', evidence: '', at: now - 2000 },
    { id: 'l3', role: 'lead', text: 'Old lesson', category: 'testing', topic: 'z', evidence: '', at: now - (windowMs + 1000) },
    { id: 'l4', role: 'lead', text: 'Bad Cat lesson', category: 'Bad Cat', topic: 'x', evidence: '', at: now - 1000 },
    { id: 'l5', role: 'lead', text: 'Retired lesson', category: 'testing', topic: 'x', evidence: '', status: 'retired', at: now - 1000 }
  ]));

  // Write suggestions - one open suggestion category 'testing' votes 3
  fs.writeFileSync(suggestionsPath, jsonl([
    { id: 's1', from: 'alice', target: 'skill:ref/LOOP.md', kind: 'tokens', text: '...', evidence: '', category: 'testing', status: 'open', votes: 3, voters: ['alice', 'bob', 'carol'], at: now - 1000 },
    { id: 's2', from: 'bob', target: 'skill:ref/LOOP.md', kind: 'tokens', text: '...', evidence: '', category: 'testing', status: 'open', votes: 1, voters: ['bob'], at: now - 2000 },
    { id: 's3', from: 'carol', target: 'skill:ref/LOOP.md', kind: 'tokens', text: '...', evidence: '', category: 'testing', status: 'open', votes: 1, voters: ['carol'], at: now - 3000 }
  ]));

  // Write episodes with kind: 'testing'
  const episodesPath = path.join(improveDir(home), 'episodes.jsonl');
  fs.writeFileSync(episodesPath, jsonl([
    { outcome: 'PASS', candidates: [{ n: 1, picked: true, rounds: 1 }], kind: 'testing', at: now - 1000 },
    { outcome: 'ESCALATE', candidates: [{ n: 1, picked: true, rounds: 2 }], kind: 'testing', at: now - 2000 },
    { outcome: 'PASS', candidates: [{ n: 1, picked: true, rounds: 1 }], kind: 'testing', at: now - 3000 },
    { outcome: 'ESCALATE', candidates: [{ n: 1, picked: true, rounds: 2 }], kind: 'testing', at: now - 4000 },
    { outcome: 'PASS', candidates: [{ n: 1, picked: true, rounds: 1 }], kind: 'testing', at: now - 5000 }
  ]));

  const episodes = [
    { outcome: 'PASS', candidates: [{ n: 1, picked: true, rounds: 1 }] },
    { outcome: 'ESCALATE', candidates: [{ n: 1, picked: true, rounds: 2 }] },
    { outcome: 'PASS', candidates: [{ n: 1, picked: true, rounds: 1 }] },
    { outcome: 'ESCALATE', candidates: [{ n: 1, picked: true, rounds: 2 }] },
    { outcome: 'PASS', candidates: [{ n: 1, picked: true, rounds: 1 }] }
  ];

  const stats = categoryStats(home, { now, windowDays, episodes: episodes.map(e => ({ ...e, kind: 'testing' })) });

  // Check testing category stats
  assert.ok(stats.testing, 'testing category should exist');
  assert.equal(stats.testing.tasks, 5);
  assert.equal(stats.testing.firstPass, 3);
  assert.equal(stats.testing.failRate, 0.4);
  assert.equal(stats.testing.lessons, 2);
  assert.equal(stats.testing.suggestions, 5); // votes 3 + 1 + 1 over open suggestions

  // Check that bad category is ignored
  assert.ok(!stats['Bad Cat'], 'Bad Cat should not exist');

  cleanup(home);
});

test('skillFile', (t) => {
  const home = tmp();

  // Create skill file
  const skillDir = path.join(home, 'skill', 'local-coder', 'ref');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'TESTING.md'), 'Skill content');

  // unknown -> null
  assert.equal(skillFile(home, 'unknown'), null);

  // testing category -> returns relative path
  assert.equal(skillFile(home, 'testing'), 'skill/local-coder/ref/TESTING.md');

  // ic.skills with existing file -> returned
  const icWithSkill = { enabled: true, skills: { testing: 'skill/local-coder/ref/TESTING.md' } };
  assert.equal(skillFile(home, 'testing', icWithSkill), 'skill/local-coder/ref/TESTING.md');

  // ic.skills with non-existing file -> null
  const icWithMissingSkill = { enabled: true, skills: { testing: 'skill/local-coder/ref/NOPE.md' } };
  assert.equal(skillFile(home, 'testing', icWithMissingSkill), null);

  // ic.skills with '../evil.md' -> null
  const icWithEvilPath = { enabled: true, skills: { testing: '../evil.md' } };
  assert.equal(skillFile(home, 'testing', icWithEvilPath), null);

  cleanup(home);
});

test('retireLessons', (t) => {
  const home = tmp();

  // Add lessons: two 'lead' lessons for 'testing' with distinct texts, one 'ui' lesson
  const lesson1 = addLesson(home, { role: 'lead', text: 'Distinct text 1', category: 'testing', topic: '', evidence: '' });
  assert.ok(lesson1.ok);

  const lesson2 = addLesson(home, { role: 'lead', text: 'Distinct text 2', category: 'testing', topic: '', evidence: '' });
  assert.ok(lesson2.ok);

  const lesson3 = addLesson(home, { role: 'lead', text: 'UI lesson', category: 'ui', topic: '', evidence: '' });
  assert.ok(lesson3.ok);

  addSuggestion(home, { from: 'lead', agent: 'alice', target: 'skill:ref/LOOP.md', kind: 'tokens', text: 'retire test suggestion', category: 'testing' });

  // retireLessons(home,'testing','p1') returns 2 entries
  const retired = retireLessons(home, 'testing', 'p1');
  assert.equal(retired.length, 2);

  // lessonsOf(home,'testing') is empty afterwards
  const remaining = lessonsOf(home, 'testing');
  assert.equal(remaining.length, 0);

  // 'ui' lesson untouched
  const uiLessons = lessonsOf(home, 'ui');
  assert.equal(uiLessons.length, 1);

  // retrieveLessons no longer contains retired texts but contains ui one
  const retrieved = retrieveLessons(home, { role: 'lead', topic: '', root: undefined });
  assert.ok(!retrieved.includes('Distinct text 1'));
  assert.ok(!retrieved.includes('Distinct text 2'));
  assert.ok(retrieved.includes('UI lesson'));

  // An open suggestion of category 'testing' becomes status 'applied'
  const suggestionsPath = path.join(improveDir(home), 'suggestions.jsonl');
  const suggestions = readRows(suggestionsPath);
  assert.equal(suggestions[0].category, 'testing');
  assert.equal(suggestions[0].status, 'applied');

  // Check distilled.jsonl
  const distilledPath = path.join(improveDir(home), 'distilled.jsonl');
  const distilledLines = fs.readFileSync(distilledPath, 'utf8').trim().split('\n').filter(l => l);
  assert.equal(distilledLines.length, 1);
  const distilled = JSON.parse(distilledLines[0]);
  assert.equal(distilled.category, 'testing');
  assert.equal(distilled.proposal, 'p1');
  assert.equal(distilled.retired.length, 2);

  cleanup(home);
});

test('addSuggestion category handling', (t) => {
  const home = tmp();

  // Valid category 'testing' -> stored
  const result1 = addSuggestion(home, { from: 'lead', agent: 'alice', target: 'skill:ref/LOOP.md', kind: 'tokens', text: '...', category: 'testing' });
  assert.ok(result1);
  assert.ok(result1.id);

  // Invalid category 'Bad Cat!' - no category key
  const result2 = addSuggestion(home, { from: 'lead', agent: 'alice', target: 'skill:ref/LOOP.md', kind: 'tokens', text: 'different text', category: 'Bad Cat!' });
  assert.ok(result2);
  assert.ok(result2.id);
  const suggestions = readRows(path.join(improveDir(home), 'suggestions.jsonl'));
  assert.equal(suggestions[0].category, 'testing');
  assert.ok(!('category' in result2));

  cleanup(home);
});

test('routing functions', (t) => {
  const home = tmp();

  // markNotLocal(home,'ui',{heldout:0.1}); isNotLocal true
  markNotLocal(home, 'ui', { heldout: 0.1 });
  assert.equal(isNotLocal(home, 'ui'), true);

  // readRouting().notLocal.ui.heldout 0.1
  const routing = readRouting(home);
  assert.equal(routing.notLocal.ui.heldout, 0.1);

  // notLocalLine(home) contains 'ui' and 'notLocal'
  const line = notLocalLine(home);
  assert.ok(line.includes('ui'));
  assert.ok(line.includes('notLocal'));

  // routingText contains 'ui'
  const text = routingText(home);
  assert.ok(text.includes('ui'));

  // fresh home -> notLocalLine '' and routingText reports no category (source returns a placeholder string, not '')
  const freshHome = tmp();
  assert.equal(notLocalLine(freshHome), '');
  assert.match(routingText(freshHome), /no category marked notLocal/);

  // clearNotLocal -> notLocalLine ''
  clearNotLocal(home, 'ui');
  assert.equal(notLocalLine(home), '');
  cleanup(home);
  cleanup(freshHome);
});
