// Job routing: which backend (a Claude tier or a local model server) runs a job. Skills and loops name JOBS
// ("triage", "dedupe", "librarian", ...), never models, so swapping a model for a job is a routing edit, not a skill edit.
//
//   config/routing.json         shipped defaults: backends{} and routes{}; every job unlisted = its default Claude agent
//   state/routing.local.json    this machine (written by `lc eval route --apply`); same shape, wins over the shipped file
//
// Backend kinds:
//   claude : { kind:'claude', agent:'checker'|'lead'|'architect' }   handled by agentcli.runAgent as before
//   local  : { kind:'local', baseUrl, apiKeyFile?, model?, think:'off'|'on'|'low'|..., maxTokens, temperature, timeoutSec }
//            tool-free jobs only (tools:'none'); tool jobs (verifier, group repair) stay on Claude until a local tool path exists
// A route may name a fallback backend, used when the local call fails, times out or returns an empty/invalid answer.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Job catalogue: id -> {tools, role, what}. `tools:'none'` jobs can be routed to a local backend today.
export const JOBS = {
  triage:        { tools: 'none',     role: 'checker', what: 'pick the next action for a failed task (loop v2/v3 round decision)' },
  dedupe:        { tools: 'none',     role: 'checker', what: 'merge duplicate QA findings into a deduped list' },
  librarian:     { tools: 'none',     role: 'checker', what: 'accept/merge/reject proposed library rules' },
  review:        { tools: 'none',     role: 'checker', what: 'review a diff against its brief and list real defects' },
  summarize:     { tools: 'none',     role: 'checker', what: 'compress a long context/digest to the facts needed next' },
  verifier:      { tools: 'verifier', role: 'checker', what: 'run checks and edit files to make a draft pass (needs tools)' },
  'group-repair': { tools: 'verifier', role: 'checker', what: 'repair a group of drafts with shell + edits (needs tools)' },
};

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }

export function loadRouting(home = HOME) {
  const shipped = readJson(path.join(home, 'config', 'routing.json')) || {};
  const local = readJson(path.join(home, 'state', 'routing.local.json')) || {};
  return {
    backends: { ...(shipped.backends || {}), ...(local.backends || {}) },
    routes: { ...(shipped.routes || {}), ...(local.routes || {}) },
  };
}

// -> { backend, spec, fallback, fallbackSpec } | null (null = no override: use the default Claude agent)
export function resolveRoute(job, home = HOME) {
  const { backends, routes } = loadRouting(home);
  const r = routes[job];
  if (!r) return null;
  const name = typeof r === 'string' ? r : r.backend;
  const fb = typeof r === 'string' ? null : r.fallback || null;
  const spec = backends[name];
  if (!spec) return null;
  return { backend: name, spec, fallback: fb, fallbackSpec: fb ? backends[fb] || null : null };
}

function apiKey(spec, home) {
  if (spec.apiKey) return spec.apiKey;
  const f = spec.apiKeyFile ? path.resolve(home, spec.apiKeyFile) : path.join(home, 'secrets', 'api-key.txt');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; }
}

// One tool-free call to a local OpenAI-compatible server. Returns the runAgent result shape.
export async function localCall(spec, prompt, { home = HOME, timeoutMs, fetchImpl = fetch } = {}) {
  const base = String(spec.baseUrl || 'http://127.0.0.1:8088/v1').replace(/\/$/, '');
  const body = {
    ...(spec.model ? { model: spec.model } : {}),
    messages: [{ role: 'user', content: prompt }],
    max_tokens: spec.maxTokens || 8000,
    temperature: spec.temperature ?? 0.3,
    top_p: spec.topP ?? 0.95, top_k: spec.topK ?? 20,
    ...(spec.think === undefined ? {} : { chat_template_kwargs: { enable_thinking: spec.think !== 'off', reasoning_effort: spec.think === 'on' ? 'high' : spec.think } }),
  };
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs || (spec.timeoutSec || 300) * 1000);
  const t0 = Date.now();
  try {
    const res = await fetchImpl(base + '/chat/completions', { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey(spec, home) }, body: JSON.stringify(body) });
    if (!res.ok) return { ok: false, error: `local backend HTTP ${res.status}` };
    const j = await res.json();
    const text = String(j.choices?.[0]?.message?.content ?? '').trim();
    const u = j.usage || {};
    const rc = j.choices?.[0]?.message?.reasoning_content; // thinking tokens: server count when given, else ~3.5 chars/token of the reasoning text
    const thinkTok = u.completion_tokens_details?.reasoning_tokens ?? (rc ? Math.ceil(String(rc).length / 3.5) : 0);
    if (!text) return { ok: false, error: 'local backend returned an empty answer', usage: { input: u.prompt_tokens || 0, cacheRead: 0, cacheWrite: 0, output: u.completion_tokens || 0 } };
    return { ok: true, text, usage: { input: u.prompt_tokens || 0, cacheRead: 0, cacheWrite: 0, output: u.completion_tokens || 0 }, cost: 0, turns: 1, local: true, thinkTok, seconds: Math.round((Date.now() - t0) / 1000) };
  } catch (e) {
    return { ok: false, error: `local backend ${e.name === 'AbortError' ? 'timed out' : String(e.message || e)}` };
  } finally { clearTimeout(t); }
}

// Used by agentcli.runAgent: returns a result when the job is routed to a local backend, else null (caller uses Claude).
// Failure of the local call returns null as well so the caller falls back to Claude (the route's fallback is always Claude here).
export async function tryLocalRoute(job, prompt, { tools = 'none', timeoutMs, home = HOME, fetchImpl } = {}) {
  if (tools !== 'none') return null;
  const r = resolveRoute(job, home);
  if (!r || r.spec.kind !== 'local') return null;
  const out = await localCall(r.spec, prompt, { home, timeoutMs, fetchImpl });
  return out.ok ? { ...out, backend: r.backend } : null;
}
