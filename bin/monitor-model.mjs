import fs from 'node:fs';
import path from 'node:path';
import { readState, writeState, raise, monitorOpts, openAlerts } from './monitor.mjs';

/** Append one JSON line to <home>/state/monitor/<file> (alerts.jsonl / checks.jsonl). */
function appendJsonl(home, file, obj) {
  const dir = path.join(home, 'state', 'monitor');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, file), JSON.stringify(obj) + '\n');
}

/**
 * Model pass: calls a read-only agent to analyze findings and return severity.
 * @param {Object} ctx - context with home, cfg, now, runner, improveAdd, probes
 * @param {Object} evidence - { findings: [], text: string }
 * @param {Object} opts - { force, model }
 * @returns {Object} { sev, text } | { skipped: true } | { error } | null
 */
export async function modelPass(ctx, evidence, opts = {}) {
  const { home, cfg, runner, improveAdd, probes = {} } = ctx;
  const nowMs = typeof ctx.now === 'function' ? ctx.now() : typeof ctx.now === 'number' ? ctx.now : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const today = nowIso.slice(0, 10);

  const o = monitorOpts(cfg);
  const state = readState(home);

  // Budget: reset on a new day
  if (!state.model || state.model.day !== today) {
    state.model = { day: today, n: 0 };
    writeState(home, state);
  }
  if (state.model.n >= o.modelMaxPerDay) return { skipped: true };

  const findings = evidence.findings ?? [];
  const evidenceText = evidence.text || '';

  // Skip if no findings, no force, no model, and baseline not elapsed
  // Treat lastModelAt === 0 as never run before (baseline not elapsed)
  const baselineElapsed = state.lastModelAt > 0 && (nowMs - state.lastModelAt >= o.baselineEveryHours * 3600000);
  if (!findings.length && !opts.force && !opts.model && !baselineElapsed) return null;

  // Probes may be functions or plain values
  const pick = async (v) => ((typeof v === 'function' ? await v() : v) || '');
  const chatDigest = probes.chatDigest ? await pick(probes.chatDigest) : '';
  const changes = probes.changes ? await pick(probes.changes) : '';

  const findingsSummary = findings.map(f => f.key || f.title || '').filter(Boolean).join(', ') || 'none';
  const compactEvidence = [
    `Findings (${findings.length}): ${findingsSummary}`,
    evidenceText,
    chatDigest,
    changes,
  ].filter(Boolean).join('\n\n');

  const prompt = 'Reply with the first line exactly SEVERITY: ok, SEVERITY: watch or SEVERITY: act. '
    + 'Then at most 8 lines: what is wrong, the evidence, and a suggested action for the architect. Read-only: do not edit anything.\n\n'
    + 'Evidence:\n' + compactEvidence;

  try {
    const res = await (runner || (await import('./agentcli.mjs')).runAgent)({
      role: 'checker',
      prompt,
      cwd: home,
      tools: 'none',
      timeoutMs: 180000,
    });

    // The runner was called: count it now, whatever the answer.
    state.model.n++;
    state.lastModelAt = nowMs;
    writeState(home, state);

    // runAgent returns { ok, text, error }; a plain string is also accepted
    let result;
    if (typeof res === 'string') result = res;
    else if (res && res.ok) result = String(res.text || '');
    else throw new Error((res && res.error) || 'Runner failed');

    // Parse severity from first line; unparseable -> watch
    const lines = result.split('\n').filter(l => l.trim());
    const match = lines[0] && lines[0].match(/^SEVERITY:\s*(ok|watch|act)\b/i);
    const severity = match ? match[1].toLowerCase() : 'watch';

    // Clamp: at most 8 lines, then at most 1200 chars
    let body = lines.slice(1).join('\n').trim().split('\n').slice(0, 8).join('\n');
    if (body.length > 1200) body = body.slice(0, 1200);

    if (findings.length > 0) {
      // Attach to the newest open alert (openAlerts is oldest first)
      const alerts = await openAlerts(home);
      const newest = alerts[alerts.length - 1];
      if (newest) appendJsonl(home, 'alerts.jsonl', { ...newest, ts: nowIso, model: { sev: severity, text: body } });
    } else if (severity === 'watch' || severity === 'act') {
      raise(home, { key: 'model-read', sev: severity, title: 'Model read: ' + severity, evidence: body.split('\n'), options: [] }, { now: nowMs, o });
    }

    if (severity !== 'ok' && improveAdd) improveAdd({ from: 'monitor', text: body });

    return { sev: severity, text: body };
  } catch (err) {
    // Runner failure = recorded in checks.jsonl, never an alert
    appendJsonl(home, 'checks.jsonl', { ts: nowIso, sev: 'error', keys: ['model'], error: err.message });
    return { error: err.message };
  }
}
