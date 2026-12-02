// bin/install-claude.mjs: install (or remove) the kit's Claude Code pieces in a user home (brief 251):
// skills (rendered once into <lcHome>/state/rendered, linked/junctioned into <home>/.claude/skills), agents,
// the marked manager-tier block in CLAUDE.md and the status-line usage gauge in settings.json.
// Usage: node bin/install-claude.mjs --role single|orchestrator|worker [--home <dir>] [--claude-md yes|no]
//        [--statusline yes|no] [--force] [--dry-run] [--uninstall] [--rendered-dir <dir>]
// CLAUDE.md and settings.json are only touched with explicit consent (yes); the default is no.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolveConfig, HOME } from './config.mjs';
import { renderVars, renderText, skillDirs, renderSkill } from './render-skills.mjs';
import { installPlan } from './setup-role.mjs';

export const BEGIN = '<!-- lc-kit:begin manager-tier -->';
export const END = '<!-- lc-kit:end manager-tier -->';
const AGENT_RE = /^<!-- lc-kit:agent sha=([0-9a-f]{16}) -->\r?\n/m;
const AGENTS = ['section-lead.md', 'quick-helper.md', 'architect.md', 'reviewer.md'];

const today = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');
const sha = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const lstat = p => fs.lstatSync(p, { throwIfNoEntry: false });

function backup(file, dry) {
  if (!fs.existsSync(file)) return null;
  const bak = `${file}.bak-${today()}`;
  if (fs.existsSync(bak)) return bak; // the first backup of the day holds the original
  if (!dry) fs.copyFileSync(file, bak);
  return bak;
}

// ---- CLAUDE.md block ----
export function blockText(srcRoot, vars) {
  const body = renderText(fs.readFileSync(path.join(srcRoot, 'skill', 'agents', 'CLAUDE-block.md'), 'utf8'), vars, 'CLAUDE-block.md').trimEnd();
  return `${BEGIN}\n${body}\n${END}\n`;
}
export function applyBlock(file, block, { dry = false } = {}) {
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  let next;
  const b = cur == null ? -1 : cur.indexOf(BEGIN), e = cur == null ? -1 : cur.indexOf(END);
  if (b >= 0 && e > b) next = cur.slice(0, b) + block.trimEnd() + cur.slice(e + END.length);
  else if (cur == null || cur === '') next = block;
  else next = cur.replace(/\s*$/, '') + '\n\n' + block;
  if (next === cur) return 'unchanged';
  const action = cur == null ? 'created' : (b >= 0 ? 'updated' : 'appended');
  if (!dry) { backup(file, dry); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, next, 'utf8'); }
  return action;
}
export function removeBlock(file, { dry = false } = {}) {
  if (!fs.existsSync(file)) return 'absent';
  const cur = fs.readFileSync(file, 'utf8');
  const b = cur.indexOf(BEGIN), e = cur.indexOf(END);
  if (b < 0 || e < b) return 'absent';
  const before = cur.slice(0, b).replace(/\s*$/, ''), after = cur.slice(e + END.length).replace(/^\s*/, '');
  const next = before && after ? before + '\n\n' + after : before + after;
  if (!dry) { backup(file, dry); fs.writeFileSync(file, next ? next.replace(/\s*$/, '') + '\n' : '', 'utf8'); }
  return 'removed';
}

// ---- skills: rendered once, linked into the user's skills folder ----
function isLinkTo(p, target) {
  const st = lstat(p);
  if (!st || !st.isSymbolicLink()) return false;
  try { return path.resolve(path.dirname(p), fs.readlinkSync(p)).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(target).toLowerCase(); } catch { return false; }
}
function removeEntry(p) { const st = lstat(p); if (!st) return; if (st.isSymbolicLink()) fs.unlinkSync(p); else fs.rmSync(p, { recursive: true, force: true }); }
export function installSkills({ lcHome, skillsRoot, renderedDir, vars, dry, force }) {
  const out = [];
  for (const name of skillDirs(lcHome)) {
    const src = path.join(lcHome, 'skill', name), rendered = path.join(renderedDir, name), dest = path.join(skillsRoot, name);
    const r = renderSkill({ srcDir: src, destDir: rendered, vars, harness: 'claude-code', dryRun: dry, force: true });
    let action;
    const st = lstat(dest);
    if (isLinkTo(dest, rendered)) action = 'unchanged';
    else if (!st || st.isSymbolicLink() || (st.isDirectory() && fs.existsSync(path.join(dest, '.lc-kit-rendered')))) {
      // nothing there, a stale link, or an old copy rendered by lc-kit itself: safe to replace
      action = st ? 'relinked' : 'linked';
      if (!dry) { if (st) removeEntry(dest); fs.mkdirSync(skillsRoot, { recursive: true }); fs.symlinkSync(rendered, dest, 'junction'); }
    } else if (force) {
      action = 'replaced (backup kept)';
      if (!dry) { fs.renameSync(dest, `${dest}.bak-${today()}`); fs.symlinkSync(rendered, dest, 'junction'); }
    } else action = 'refused (exists and was not installed by lc-kit; use force)';
    out.push(`skill ${name}: ${action} -> ${rendered} [render ${r.action}]`);
  }
  return out;
}
export function removeSkills({ lcHome, skillsRoot, renderedDir, dry }) {
  const out = [];
  for (const name of skillDirs(lcHome)) {
    const dest = path.join(skillsRoot, name);
    if (isLinkTo(dest, path.join(renderedDir, name))) { if (!dry) removeEntry(dest); out.push(`skill ${name}: link removed`); }
  }
  return out;
}

// ---- agents (marker line carries a hash of the file as installed; an edited file no longer matches) ----
function agentContent(srcRoot, file, vars) {
  const text = renderText(fs.readFileSync(path.join(srcRoot, 'skill', 'agents', file), 'utf8'), vars, file);
  const head = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/)[0];
  return `${head}<!-- lc-kit:agent sha=${sha(text)} -->\n${text.slice(head.length)}`;
}
function agentState(file) { // 'absent' | 'ours' (marker, unmodified) | 'modified' (marker, edited) | 'foreign'
  if (!fs.existsSync(file)) return 'absent';
  const t = fs.readFileSync(file, 'utf8'), m = t.match(AGENT_RE);
  if (!m) return 'foreign';
  return sha(t.replace(AGENT_RE, '')) === m[1] ? 'ours' : 'modified';
}
export function installAgents({ srcRoot, agentsDir, vars, dry, force }) {
  const out = [];
  for (const f of AGENTS) {
    const dest = path.join(agentsDir, f), content = agentContent(srcRoot, f, vars), state = agentState(dest);
    let action;
    if (state === 'ours' && fs.readFileSync(dest, 'utf8') === content) action = 'unchanged';
    else if (state === 'absent' || state === 'ours') action = state === 'absent' ? 'created' : 'updated';
    else if (force) action = 'replaced (backup kept)';
    else action = `refused (${state === 'modified' ? 'you edited it' : 'not installed by lc-kit'}; -Force replaces it and keeps a backup)`;
    if (!action.startsWith('refused') && action !== 'unchanged' && !dry) {
      fs.mkdirSync(agentsDir, { recursive: true });
      if (state === 'modified' || state === 'foreign') backup(dest, dry);
      fs.writeFileSync(dest, content, 'utf8');
    }
    out.push(`agent ${f.replace(/\.md$/, '')}: ${action}`);
  }
  return out;
}
export function removeAgents({ agentsDir, dry }) {
  const out = [];
  for (const f of AGENTS) {
    const dest = path.join(agentsDir, f);
    if (agentState(dest) === 'ours') { if (!dry) fs.rmSync(dest, { force: true }); out.push(`agent ${f}: removed`); }
    else if (fs.existsSync(dest)) out.push(`agent ${f}: kept (modified or not ours)`);
  }
  return out;
}

// ---- settings.json status line (merged; other keys untouched; an existing status line is chained) ----
export function statusLineCommand(lcHome, nodePath) {
  return `"${nodePath.replace(/\\/g, '/')}" "${path.join(lcHome, 'bin', 'statusline.mjs').replace(/\\/g, '/')}"`;
}
const ours = cmd => typeof cmd === 'string' && /statusline\.mjs/.test(cmd);
export function applyStatusLine(file, lcHome, { dry = false, nodePath = process.execPath, stateFile } = {}) {
  let cur = {};
  if (fs.existsSync(file)) { try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return 'skipped (settings.json is not valid JSON; fix it first)'; } }
  const prev = cur.statusLine;
  const want = { type: 'command', command: statusLineCommand(lcHome, nodePath), refreshInterval: 60 };
  if (prev && ours(prev.command)) {
    if (prev.command.startsWith(want.command) && prev.refreshInterval === 60) return 'unchanged';
    const i = prev.command.indexOf(' --chain '); // refresh our entry, keep its chain
    if (i > 0) want.command += prev.command.slice(i);
  } else if (prev && prev.command) { // keep the user's own status line as a chained command
    want.command += ` --chain ${JSON.stringify(prev.command)}`;
    if (!dry && stateFile) { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(prev, null, 2)); }
  }
  const next = { ...cur, statusLine: want };
  if (!dry) { backup(file, dry); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', 'utf8'); }
  return prev ? 'updated' : 'added';
}
export function removeStatusLine(file, { dry = false, stateFile } = {}) {
  if (!fs.existsSync(file)) return 'absent';
  let cur; try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return 'skipped'; }
  if (!cur.statusLine || !ours(cur.statusLine.command)) return 'absent';
  let prev = null; try { prev = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  if (prev) cur.statusLine = prev; else delete cur.statusLine;
  if (!dry) { backup(file, dry); fs.writeFileSync(file, JSON.stringify(cur, null, 2) + '\n', 'utf8'); if (stateFile) fs.rmSync(stateFile, { force: true }); }
  return prev ? 'restored previous' : 'removed';
}

export const PROJECT_HINT = [
  'Project CLAUDE.md is not installed by lc-kit (it is a project file). In each project that runs large jobs, under Workflow > Delegation add:',
  '  "For large jobs use the local-coder MANAGER TIER: the main session is a manager that only routes (dispatch, checks, server capacity), one persistent architect decides and writes every plan and brief (owner questions only at intake), section leads run `lc` and verify their own diffs; the persist-agents rule applies to every lead, and the manager reruns each lead\'s acceptance command before releasing its claims."',
  '  Optionally: "The architect owns the AI/balance debt list in the job\'s DECISIONS.md and decides at the end whether a polish lead is needed."'
];

export function installClaude(o) {
  const lcHome = o.lcHome || HOME, userHome = o.home || process.env.USERPROFILE || process.env.HOME || os.homedir();
  const role = o.role || 'single', plan = installPlan(role), dry = !!o.dry;
  const claude = path.join(userHome, '.claude'), lines = [`role ${role}${dry ? ' (dry run)' : ''}`];
  const renderedDir = o.renderedDir || path.join(lcHome, 'state', 'rendered');
  const stateFile = o.stateFile || path.join(lcHome, 'state', 'statusline-prev.json');
  const consent = v => v === 'yes' || v === true;
  if (!plan.skills && !plan.agents && !plan.claudeMd) { lines.push('worker: no skills, agents or CLAUDE.md (no Claude agents run on a worker)'); return lines; }
  const cfg = resolveConfig({ home: lcHome });
  const skillsRoot = path.join(claude, 'skills');
  const vars = renderVars('claude-code', cfg, skillsRoot);
  if (o.uninstall) {
    lines.push(...removeSkills({ lcHome, skillsRoot, renderedDir, dry }), ...removeAgents({ agentsDir: path.join(claude, 'agents'), dry }));
    lines.push('CLAUDE.md block: ' + removeBlock(path.join(claude, 'CLAUDE.md'), { dry }));
    lines.push('status line: ' + removeStatusLine(path.join(claude, 'settings.json'), { dry, stateFile }));
    return lines;
  }
  if (plan.skills) lines.push(...installSkills({ lcHome, skillsRoot, renderedDir, vars, dry, force: o.force }));
  if (plan.agents) lines.push(...installAgents({ srcRoot: lcHome, agentsDir: path.join(claude, 'agents'), vars, dry, force: o.force }));
  if (plan.claudeMd) {
    if (consent(o.claudeMd)) lines.push('CLAUDE.md manager-tier block: ' + applyBlock(path.join(claude, 'CLAUDE.md'), blockText(lcHome, vars), { dry }));
    else lines.push('CLAUDE.md manager-tier block: skipped (no consent; re-run with -ClaudeMd yes / --claude-md yes)');
    lines.push(...PROJECT_HINT);
  }
  if (plan.statusLine) {
    if (consent(o.statusLine)) lines.push('status-line usage gauge: ' + applyStatusLine(path.join(claude, 'settings.json'), lcHome, { dry, nodePath: o.nodePath || process.execPath, stateFile }));
    else lines.push('status-line usage gauge: skipped (no consent; -StatusLine yes / --statusline yes)');
  }
  if (plan.vmHint) lines.push('test VMs (optional, elevated, one-time): powershell -ExecutionPolicy Bypass -File setup\\vm.ps1 (see vm/README.md)');
  if (plan.managerTier) lines.push('manager tier: on (MANAGER.md; agents section-lead, quick-helper)');
  return lines;
}

function parse(argv) {
  const f = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === '--role') f.role = v(); else if (a === '--home') f.home = v(); else if (a === '--lc-home') f.lcHome = v();
    else if (a === '--claude-md') f.claudeMd = v(); else if (a === '--statusline') f.statusLine = v();
    else if (a === '--rendered-dir') f.renderedDir = v(); else if (a === '--force') f.force = true;
    else if (a === '--dry-run') f.dry = true; else if (a === '--uninstall') f.uninstall = true;
  }
  return f;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(installClaude(parse(process.argv.slice(2))).join('\n')); }
  catch (e) { console.error('install-claude: ' + e.message); process.exit(1); }
}
