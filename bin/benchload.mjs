import { readFileSync, readdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LC_HOME = join(__dirname, '..');

const INSTRUCTION = 'Summarise this module, then write a patch that adds input validation';
const PREFIX_TOKENS = 1500;
const CHARS_PER_TOKEN = 3.5;

/**
 * Build the deterministic workload from this repo's bin/*.mjs and prompts/*.md files.
 * Every task = same shared system prefix (~1500 tokens) + a per-task user message
 * (a fixed slice of the corpus + instruction) sized to min(0.45*ctxPerSlot, 6000) tokens.
 * Every 3rd task (1-indexed 3, 6, ...) reuses the previous task's whole prompt (cache reuse).
 * @param {Object} options
 * @param {string} [options.home] - Repo home directory
 * @param {number} [options.concurrency] - Number of tasks (one per concurrent request)
 * @param {number} [options.ctxPerSlot] - Per-slot context size
 * @returns {{messages: Array<{role: string, content: string}>}[]}
 */
export function buildWorkload({
  home = LC_HOME,
  concurrency = 1,
  ctxPerSlot,
} = {}) {
  const listFiles = (dir, ext) => existsSync(dir)
    ? readdirSync(dir).filter(f => f.endsWith(ext)).sort()
    : [];
  const binDir = join(home, 'bin');
  const promptsDir = join(home, 'prompts');

  const corpus = [
    ...listFiles(binDir, '.mjs').map(f => `# bin/${f}\n${readFileSync(join(binDir, f), 'utf-8')}`),
    ...listFiles(promptsDir, '.md').map(f => `# prompts/${f}\n${readFileSync(join(promptsDir, f), 'utf-8')}`),
  ].join('\n\n');

  const prefixMessage = { role: 'system', content: corpus.slice(0, Math.floor(PREFIX_TOKENS * CHARS_PER_TOKEN)) };
  const targetTokens = ctxPerSlot ? Math.min(0.45 * ctxPerSlot, 6000) : 6000;
  const sliceChars = Math.max(1, Math.floor(targetTokens * CHARS_PER_TOKEN));
  const modulo = Math.max(1, corpus.length);

  const tasks = [];
  for (let i = 0; i < concurrency; i++) {
    if (i > 0 && i % 3 === 2) {
      // 3rd, 6th, ... task: reuse the previous task's whole prompt
      tasks.push(tasks[i - 1]);
      continue;
    }
    const start = (i * sliceChars) % modulo;
    const slice = corpus.slice(start, start + sliceChars);
    tasks.push({ messages: [prefixMessage, { role: 'user', content: `${slice}\n\n${INSTRUCTION}` }] });
  }
  return tasks;
}

/**
 * Run one chat completion. Never throws; failures are returned as results with errors.
 * @param {{messages: Array}} entry
 * @param {string} baseUrl
 * @param {string} [apiKey]
 * @param {number} maxTokens
 * @param {number} maxMs - per-request timeout
 * @param {AbortSignal} [signal]
 */
async function runRequest(entry, baseUrl, apiKey, maxTokens, maxMs, signal) {
  const startTime = Date.now();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), maxMs);

  const failed = (message, kvFail = false) => ({
    kvFail,
    errors: [message],
    usage: undefined,
    timings: { prompt_n: 0, predicted_n: 0, cache_n: 0, durationMs: Date.now() - startTime },
  });

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        messages: entry.messages,
        max_tokens: maxTokens,
        temperature: 0.6,
        seed: 1,
        stream: false,
        chat_template_kwargs: { enable_thinking: true },
      }),
      signal: AbortSignal.any([signal, controller.signal].filter(Boolean)),
    });

    const text = await response.text();
    const kvFail = text.includes('exceeds the available context');
    if (!response.ok || text.includes('context size') || kvFail) {
      return failed(`HTTP ${response.status}: ${text.slice(0, 200)}`, kvFail);
    }

    const data = JSON.parse(text);
    const hasTimings = Boolean(data.timings && data.timings.prompt_n !== undefined);
    const promptTokens = hasTimings ? data.timings.prompt_n : (data.usage?.prompt_tokens ?? 0);
    const genTokens = hasTimings ? (data.timings.predicted_n ?? 0) : (data.usage?.completion_tokens ?? 0);
    const cacheTokens = hasTimings ? (data.timings.cache_n ?? 0) : (data.usage?.cache_read_tokens ?? 0);

    return {
      kvFail: false,
      errors: [],
      usage: { promptTokens, genTokens, cacheTokens },
      timings: { prompt_n: promptTokens, predicted_n: genTokens, cache_n: cacheTokens, durationMs: Date.now() - startTime },
    };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Run the benchload: 2 rounds of `concurrency` simultaneous requests.
 * No new round starts after maxMs; an abort keeps the partial results.
 * @param {Object} options
 * @param {string} options.baseUrl - Server base URL (POST {baseUrl}/v1/chat/completions)
 * @param {string} [options.apiKey]
 * @param {number} options.concurrency
 * @param {number} [options.ctxPerSlot]
 * @param {number} [options.maxMs=55000]
 * @param {number} [options.maxTokens=256]
 * @param {AbortSignal} [options.signal]
 * @param {string} [options.home]
 */
export async function runBenchload({
  baseUrl,
  apiKey,
  concurrency,
  ctxPerSlot,
  maxMs = 55000,
  maxTokens = 256,
  signal,
  home = LC_HOME,
}) {
  const conc = Math.max(1, concurrency ?? 1);
  const workload = buildWorkload({ home, concurrency: conc, ctxPerSlot });

  const results = [];
  const runStart = Date.now();

  for (let round = 0; round < 2; round++) {
    if (Date.now() - runStart >= maxMs || signal?.aborted) {
      break;
    }
    const batch = await Promise.all(
      workload.map(entry => runRequest(entry, baseUrl, apiKey, maxTokens, maxMs, signal))
    );
    results.push(...batch);
  }

  const wallMs = Math.max(1, Date.now() - runStart);
  const seconds = wallMs / 1000;
  const succeeded = results.filter(r => r.errors.length === 0);
  const sum = key => results.reduce((s, r) => s + (r.usage?.[key] ?? 0), 0);
  const promptTokens = sum('promptTokens');
  const genTokens = sum('genTokens');
  const cachedTokens = sum('cacheTokens');

  // p95 (nearest rank) of prompt+generated tokens over completed requests
  const ctxSizes = succeeded
    .map(r => r.timings.prompt_n + r.timings.predicted_n)
    .sort((a, b) => a - b);
  const ctxTokensP95 = ctxSizes.length > 0
    ? ctxSizes[Math.min(ctxSizes.length - 1, Math.ceil(0.95 * ctxSizes.length) - 1)]
    : 0;

  return {
    ok: true,
    requests: results.length,
    completed: succeeded.length,
    concurrency:conc,
    errors: results.length - succeeded.length,
    kvFail: results.filter(r => r.kvFail).length,
    promptTokens,
    cachedTokens,
    genTokens,
    wallMs,
    promptTps: promptTokens / seconds,
    genTps: genTokens / seconds,
    usefulTps: (promptTokens * 0.25 + genTokens) / seconds,
    ctxTokensP95,
    errorSamples: results
      .filter(r => r.errors.length > 0)
      .map(r => ({ error: r.errors[0], timings: r.timings })),
  };
}
