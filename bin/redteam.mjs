// Red-team support: scope gate, hypothesis ledger, verdict parsing, code redaction for Claude-facing output,
// and the egress lockdown script. Pure functions + small file helpers; lc.mjs wires them into commands.
import fs from 'node:fs';
import path from 'node:path';

export const RT_ROLES = new Set(['hunter', 'attacker']);

// ---------- scope: red-team tasks only run when the owner wrote down what is authorised ----------
export const SCOPE_TEMPLATE = `# Red-team scope (written by the owner; lc refuses hunter/attacker tasks without it)
authorized-by: <your name>
expires: <YYYY-MM-DD>
targets:
- <what may be attacked, e.g. "this repository's code" or "the build of X running inside lc VMs">
out-of-scope:
- any system outside lc VMs and this repository
- real user data, real credentials, third-party services
notes:
- attacks execute only inside lc VMs (no network); nothing is run against live systems
`;

export const scopeFile = root => path.join(root, '.lc', 'redteam', 'SCOPE.md');

export function parseScope(text) {
  const get = k => (new RegExp(`^${k}:\\s*(.+)$`, 'mi').exec(text) || [])[1]?.trim() || '';
  const targets = [];
  const m = /^targets:\s*\n((?:\s*-\s*.+\n?)+)/mi.exec(text);
  if (m) for (const l of m[1].split('\n')) { const t = /^\s*-\s*(.+)$/.exec(l); if (t) targets.push(t[1].trim()); }
  return { authorizedBy: get('authorized-by'), expires: get('expires'), targets };
}

export function scopeOk(root, today = new Date()) {
  const f = scopeFile(root);
  if (!fs.existsSync(f)) return { ok: false, reason: `no scope file: the owner must fill ${path.relative(root, f)} (lc rt init writes a template)` };
  const s = parseScope(fs.readFileSync(f, 'utf8'));
  if (!s.authorizedBy || /^</.test(s.authorizedBy)) return { ok: false, reason: 'scope has no authorized-by' };
  if (!s.targets.length || s.targets.some(t => /^</.test(t))) return { ok: false, reason: 'scope lists no targets' };
  const exp = /^\d{4}-\d{2}-\d{2}$/.test(s.expires) ? new Date(s.expires + 'T23:59:59') : null;
  if (!exp) return { ok: false, reason: 'scope has no valid expires date (YYYY-MM-DD)' };
  if (exp < today) return { ok: false, reason: `scope expired on ${s.expires}` };
  return { ok: true, scope: s };
}

// ---------- redaction: Claude sees conclusions, not code ----------
// Fenced code blocks become a placeholder, long inline code spans are cut, every line is capped.
export function redact(text, maxLine = 200) {
  let out = String(text || '').replace(/```[^\n]*\n([\s\S]*?)(```|$)/g, (_, body) => `[code omitted: ${body.split('\n').filter(Boolean).length} lines; the local model keeps it]`);
  out = out.replace(/`([^`\n]{60,})`/g, (_, s) => '`' + s.slice(0, 40) + '…`');
  return out.split('\n').map(l => (l.length > maxLine ? l.slice(0, maxLine) + '…' : l)).join('\n');
}

// ---------- verdicts from attacker reports ----------
export function parseVerdict(text) {
  const t = String(text || '');
  const v = /VERDICT:\s*(PROVEN|DISPROVEN|INCONCLUSIVE|BLOCKED)/i.exec(t);
  const sev = /SEVERITY:\s*(critical|high|medium|low|none)/i.exec(t);
  const ev = /EVIDENCE:\s*(.+)/i.exec(t);
  return { verdict: v ? v[1].toUpperCase() : 'UNCLEAR', severity: sev ? sev[1].toLowerCase() : '', evidence: ev ? ev[1].trim().slice(0, 240) : '' };
}

// Hunter reports: lines like "[S3][high] src/auth.ts:42 missing ownership check — idea: ... — prove: ..."
export function parseSuspicious(text) {
  return String(text || '').split('\n').map(l => /^\s*[-*]?\s*\[S(\d+)\]\s*\[(critical|high|medium|low)\]\s*(.+)$/i.exec(l)).filter(Boolean)
    .map(m => ({ n: +m[1], severity: m[2].toLowerCase(), text: m[3].trim() }));
}

// ---------- hypothesis ledger: what was tried, so rounds do not repeat each other ----------
const jobName = j => { if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(j || '')) throw new Error(`bad job name "${j}"`); return j; };
export const ledgerFile = (root, job) => path.join(root, '.lc', 'redteam', jobName(job), 'ledger.json');

export function readLedger(root, job) {
  const f = ledgerFile(root, job);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { next: 1, items: [] };
}
function writeLedger(root, job, l) { const f = ledgerFile(root, job); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(l, null, 2)); }

export const STATUSES = ['open', 'testing', 'proven', 'disproven', 'inconclusive', 'blocked', 'dropped'];

export function addHyp(root, job, idea, tags = []) {
  const l = readLedger(root, job);
  const norm = s => s.toLowerCase().replace(/\W+/g, ' ').trim();
  const dup = l.items.find(x => norm(x.idea) === norm(idea));
  if (dup) return { id: dup.id, duplicate: true };
  const id = 'H' + l.next++;
  l.items.push({ id, idea: idea.slice(0, 300), tags, status: 'open', severity: '', evidence: '', tasks: [], updated: new Date().toISOString() });
  writeLedger(root, job, l);
  return { id, duplicate: false };
}

export function setHyp(root, job, id, patch) {
  const l = readLedger(root, job);
  const h = l.items.find(x => x.id.toLowerCase() === String(id).toLowerCase());
  if (!h) throw new Error(`no hypothesis ${id} in ${job}`);
  if (patch.status && !STATUSES.includes(patch.status)) throw new Error(`status must be one of ${STATUSES.join(', ')}`);
  if (patch.task) { h.tasks.push(patch.task); delete patch.task; }
  Object.assign(h, patch, { updated: new Date().toISOString() });
  writeLedger(root, job, l);
  return h;
}

// Called by lc after an attacker task with "job:" and "hyp:" finishes.
export function recordAttempt(root, job, id, taskRel, reportText) {
  const v = parseVerdict(reportText);
  const status = { PROVEN: 'proven', DISPROVEN: 'disproven', INCONCLUSIVE: 'inconclusive', BLOCKED: 'blocked' }[v.verdict] || 'inconclusive';
  const l = readLedger(root, job);
  const h = l.items.find(x => x.id.toLowerCase() === String(id).toLowerCase());
  if (!h) return null;
  // A proof wins over later failed attempts of the same idea from another angle.
  const keep = h.status === 'proven' && status !== 'proven';
  return setHyp(root, job, id, keep ? { task: taskRel } : { status, severity: v.severity || h.severity, evidence: redact(v.evidence, 240), task: taskRel });
}

export function renderLedger(l, filter) {
  const items = filter ? l.items.filter(x => x.status === filter) : l.items;
  const count = s => l.items.filter(x => x.status === s).length;
  const head = `${l.items.length} hypotheses: ` + STATUSES.map(s => `${s} ${count(s)}`).filter(x => !/ 0$/.test(x)).join(', ');
  return [head, ...items.map(x => `${x.id.padEnd(5)} ${x.status.padEnd(12)} ${(x.severity || '').padEnd(8)} ${x.idea.slice(0, 110)}${x.evidence ? `\n      evidence: ${x.evidence}` : ''}`)].join('\n');
}

// ---------- egress lockdown (Windows Firewall + Windows Error Reporting) ----------
// Outbound block rules for the inference runtime and any extra analysis tools, and no crash-dump uploads for them
// (a llama-server crash dump would contain prompts and code). Needs an elevated PowerShell, so lc only prints it.
export const RULE_PREFIX = 'lc-lockdown';
export function lockdownPrograms(home, cfg) {
  const progs = [];
  const rt = path.join(home, 'runtime');
  if (fs.existsSync(rt)) for (const d of fs.readdirSync(rt)) {
    const dir = path.join(rt, d);
    if (!fs.statSync(dir).isDirectory() || d === 'browser') continue;
    for (const f of fs.readdirSync(dir)) if (/\.exe$/i.test(f)) progs.push(path.join(dir, f));
  }
  for (const p of cfg?.lockdown?.extraPrograms || []) progs.push(path.resolve(p));
  return progs;
}

const q = s => `'${String(s).replace(/'/g, "''")}'`;
export function lockdownScript(programs) {
  const names = [...new Set(programs.map(p => path.basename(p)))];
  return [
    '# Run in an ELEVATED PowerShell. Blocks all outbound network for these programs and stops Windows Error',
    '# Reporting from uploading their crash dumps. Loopback (127.0.0.1) traffic is not affected by these rules.',
    `Get-NetFirewallRule -DisplayName '${RULE_PREFIX}*' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
    ...programs.map(p => `New-NetFirewallRule -DisplayName ${q(`${RULE_PREFIX} ${path.basename(path.dirname(p))}/${path.basename(p)}`)} -Direction Outbound -Action Block -Program ${q(p)} -Profile Any | Out-Null`),
    `$wer = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\Windows Error Reporting\\ExcludedApplications'`,
    'if (-not (Test-Path $wer)) { New-Item -Path $wer -Force | Out-Null }  # never -Force an existing key: it would wipe its values',
    ...names.map(n => `New-ItemProperty -Path $wer -Name ${q(n)} -Value 1 -PropertyType DWord -Force | Out-Null`),
    `"lockdown: ${programs.length} outbound block rule(s), ${names.length} WER exclusion(s)"`,
  ].join('\n');
}

// Non-elevated check: which programs have an enabled outbound block rule, and which are excluded from WER.
export function lockdownCheckScript(programs) {
  return [
    `$rules = Get-NetFirewallRule -DisplayName '${RULE_PREFIX}*' -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Outbound' -and $_.Action -eq 'Block' }`,
    '$blocked = @($rules | Get-NetFirewallApplicationFilter | ForEach-Object { $_.Program.ToLower() })',
    `$wer = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\Windows Error Reporting\\ExcludedApplications' -ErrorAction SilentlyContinue`,
    ...programs.map(p => `"{0}|{1}|{2}" -f ${q(p)}, ($blocked -contains ${q(p.toLowerCase())}), [bool]($wer.${'"' + path.basename(p) + '"'} -eq 1)`),
  ].join('\n');
}

export function parseLockdownCheck(out) {
  return String(out).split(/\r?\n/).map(l => l.trim().split('|')).filter(x => x.length === 3)
    .map(([program, fw, wer]) => ({ program, firewall: /true/i.test(fw), wer: /true/i.test(wer) }));
}
