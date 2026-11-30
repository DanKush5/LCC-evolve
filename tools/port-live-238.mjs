#!/usr/bin/env node
// Port the adaptive VM pool (Phase 1, job 238) from this kit into a live local-coder home.
//   node tools/port-live-238.mjs <live-home> [--dry-run]
// The live home is NOT a copy of the kit (different config layout, older lc.mjs), so shared files are PATCHED, not copied:
//   - bin/vmpool.mjs: new file, copied (kit-only code; an existing different one is overwritten);
//   - bin/coord.mjs, bin/lc.mjs: the edits in tools/port-live-238.patches.json ({old,new} text pairs). Each is applied only when its
//     "old" text occurs exactly once in the live file; if any anchor is missing or ambiguous the file is left UNTOUCHED (all or nothing
//     per file, so a half-patched lc is never written). Patches whose "new" text is already present are skipped (re-runnable);
//   - the two live skill texts get the "vm: pool" paragraphs.
// It NEVER touches vm/broker/ or vm/*.mjs (Phase 2 needs the owner's elevated install run, vm/README.md 7b), config files (the pool
// defaults live in code; an optional "vmPool" block in the live config.json overrides them) or the installed broker.
// --dry-run changes nothing and prints what would happen. Exit 1 when something needs manual work.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const live = args.find(a => !a.startsWith('--'));
const dry = args.includes('--dry-run');
if (!live) { console.log('usage: node tools/port-live-238.mjs <live-home> [--dry-run]'); process.exit(2); }
const LIVE = path.resolve(live);
if (!fs.existsSync(path.join(LIVE, 'bin', 'lc.mjs'))) { console.log(`not a local-coder home: ${LIVE} (no bin/lc.mjs)`); process.exit(2); }
if (LIVE.toLowerCase() === KIT.toLowerCase()) { console.log('live home and kit are the same folder'); process.exit(2); }
const norm = t => t.replace(/\r\n/g, '\n');
const count = (t, x) => t.split(x).length - 1;
let blocked = 0, changed = 0;

{ // bin/vmpool.mjs
  const src = path.join(KIT, 'bin', 'vmpool.mjs'), dst = path.join(LIVE, 'bin', 'vmpool.mjs');
  const k = fs.readFileSync(src, 'utf8');
  if (fs.existsSync(dst) && norm(fs.readFileSync(dst, 'utf8')) === norm(k)) console.log('same     bin/vmpool.mjs');
  else { console.log(`${dry ? 'would copy' : 'copied'} bin/vmpool.mjs`); changed++; if (!dry) fs.writeFileSync(dst, k); }
}
const PATCHES = JSON.parse(fs.readFileSync(path.join(KIT, 'tools', 'port-live-238.patches.json'), 'utf8'));
for (const [rel, list] of Object.entries(PATCHES)) {
  const dst = path.join(LIVE, rel);
  const raw = fs.readFileSync(dst, 'utf8'), crlf = raw.includes('\r\n');
  let t = norm(raw); const done = [], problems = [];
  list.forEach((p0, i) => {
    // "alts": the same edit written against a live variant of the anchor (live lc.mjs is older/different from the kit's); first usable wins
    let p = p0;
    if (!(norm(p0.new) !== norm(p0.old) && t.includes(norm(p0.new))) && count(t, norm(p0.old)) !== 1) p = (p0.alts || []).find(a => (norm(a.new) !== norm(a.old) && t.includes(norm(a.new))) || count(t, norm(a.old)) === 1) || p0;
    const o = norm(p.old), n = norm(p.new);
    if (o !== n && t.includes(n)) return; // already ported (the new text is present)
    const c = count(t, o);
    if (c !== 1) { problems.push(`patch ${i + 1}/${list.length}: anchor ${c ? 'occurs ' + c + ' times' : 'not found'}: ${JSON.stringify(o.slice(0, 70))}`); return; }
    t = t.split(o).join(n); done.push(i + 1);
  });
  if (problems.length) { blocked++; console.log(`BLOCKED  ${rel}: ${problems.length} of ${list.length} patch(es) do not apply (file left untouched):\n         ${problems.join('\n         ')}`); continue; }
  if (!done.length) { console.log(`same     ${rel} (already patched)`); continue; }
  console.log(`${dry ? 'would patch' : 'patched'} ${rel}: ${done.length} of ${list.length} edit(s)`); changed++;
  if (!dry) fs.writeFileSync(dst, crlf ? t.replace(/\n/g, '\r\n') : t);
}

// Skill texts: live copies are plain text (the kit ones are templates), so patch the one sentence each.
const SKILL_PATCHES = [
  ['skill/qa/QA-LEAD.md',
    'A browser task runs only on its own VM, one at a time per VM, so extra browser cards just queue while slots sit idle: keep at most one browser card per leased VM in flight and fill your other 1-2 in-flight places with cards that need no VM',
    'Browser cards use `vm: pool` by default: the scheduler lends any idle prepared pool VM (one task per VM) and `lc` opens more pool VMs when a card has waited about a minute and the broker has room, so you need no leased VM of your own and may keep several browser cards in flight (`lc load` shows "wait for VM pool (opening pool-N)"); name a leased VM only for `live: on` or a VM you prepared by hand. Fill the rest of your in-flight places with cards that need no VM'],
  ['skill/local-coder/ref/VMS-BROWSER.md',
    '- Browser testing by the local model: only in a leased VM prepared with',
    '- VM pool (default for browser cards): write `vm: pool` in a `role: browsertest` card (with `serve:`/`build:`, not `live: on`). The scheduler lends an idle, prepared `lc-pool-N` VM for the one task and takes it back; when every pool VM is busy and the card has waited `vmPool.openAfterSec` (60 s) with LLM slots free, lc starts or creates+preps another (up to `vmPool.max`, default the broker\'s maxVms; the broker still refuses past its own ceiling). Idle pool VMs stop after `vmPool.idleStopMin` (5 min, never within `vmPool.minUpMin` = 10 of opening) and stopped ones are destroyed after `vmPool.destroyAfterMin` (240 min) or when the repo\'s deps hash changes. `lc vm pool` shows it, `lc load` shows why a ticket waits. Pool VMs are lc\'s: never `lc vm open` them or name them in a card.\n- Browser testing by the local model: in the pool (`vm: pool`) or in a leased VM prepared with'],
];
for (const [rel, from, to] of SKILL_PATCHES) {
  const f = path.join(LIVE, rel);
  if (!fs.existsSync(f)) { console.log(`skill    ${rel}: not present in live (skipped)`); continue; }
  const raw = fs.readFileSync(f, 'utf8'), crlf = raw.includes('\r\n'), t = norm(raw);
  if (t.includes(to.slice(0, 60))) { console.log(`same     ${rel} (already patched)`); continue; }
  if (count(t, from) !== 1) { console.log(`MANUAL   ${rel}: the expected sentence is not (exactly once) in the live copy; add the "vm: pool" paragraph from the kit's skill/ text by hand`); blocked++; continue; }
  console.log(`${dry ? 'would patch' : 'patched'} ${rel}`); changed++;
  if (!dry) { const out = t.split(from).join(to); fs.writeFileSync(f, crlf ? out.replace(/\n/g, '\r\n') : out); }
}

console.log(`\n${dry ? 'DRY RUN (nothing written). ' : ''}${changed} change(s), ${blocked} blocked/manual. vm/broker/ untouched (Phase 2: owner admin step, vm/README.md 7b).`);
process.exit(blocked ? 1 : 0);
