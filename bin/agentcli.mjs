import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveConfig } from './config.mjs';

// Resolve agent config from config.mjs
export function resolveAgent(role, cfg) {
  const config = cfg || resolveConfig();
  const model = config.agents[role];
  return { harness: config.harness, model };
}

// Build CLI args for the specified harness and tools mode
export function buildArgs({ harness, model, tools, commands, maxTurns, maxBudgetUsd }) {
  if (harness === 'claude-code') {
    if (tools === 'judge') { // lean tool-free call (~0.7k context tokens instead of ~46k): eval/judge.mjs
      return ['-p', '--model', model, '--output-format', 'json', '--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config', '--setting-sources', '', '--tools', '', '--system-prompt', 'You are a precise grader. Reply exactly in the format you are asked for.'];
    }
    if (tools === 'none') {
      return ['-p', '--model', model, '--output-format', 'json'];
    } else if (tools === 'verifier') {
      // Reuse haikuArgs from bin/loopv3.mjs
      const verifierTools = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'PowerShell'];
      const bash = ['node .lcv/check.mjs', 'npm run typecheck', ...(commands || [])].filter((c, i, a) => a.indexOf(c) === i).flatMap(c => [`Bash(${c})`, `PowerShell(${c})`]);
      bash.push('Bash(npm run sim:*)', 'PowerShell(npm run sim:*)');
      return ['-p', '--model', model, '--output-format', 'json', '--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config',
        '--setting-sources', '', '--tools', verifierTools.join(','), '--allowedTools', ...['Read', 'Edit', 'Write', 'Glob', 'Grep', ...bash],
        '--disallowedTools', 'WebFetch', 'WebSearch', 'Task',
        ...(maxTurns > 0 ? ['--max-turns', String(maxTurns)] : []), ...(maxBudgetUsd > 0 ? ['--max-budget-usd', String(maxBudgetUsd)] : [])];
    } else if (tools === 'research') {
      // Cloud tier only (never the local model): web search/fetch, no file, shell or subagent tools.
      return ['-p', '--model', model, '--output-format', 'json', '--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config',
        '--setting-sources', '', '--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch', 'WebFetch',
        '--disallowedTools', 'Bash', 'PowerShell', 'Edit', 'Write', 'Read', 'Task'];
    }
  } else if (harness === 'codex') {
    // Codex CLI (verified 2026-11-24): https://learn.chatgpt.com/docs/non-interactive-mode ; -o <file> is added in runAgent
    if (tools === 'none') {
      return ['exec', '-m', model, '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '-'];
    } else if (tools === 'verifier') {
      return ['exec', '-m', model, '--json', '--sandbox', 'workspace-write', '--skip-git-repo-check', '--ephemeral', '-'];
    } else if (tools === 'research') {
      // read-only sandbox + live web search (cloud tier only); unverified against a real codex install
      return ['exec', '-m', model, '--json', '--sandbox', 'read-only', '-c', 'web_search="live"', '--skip-git-repo-check', '--ephemeral', '-'];
    }
  } else if (harness === 'agy') {
    if (tools === 'none') {
      return ['-p', '--model', model, '--output-format', 'json'];
    } else if (tools === 'verifier') {
      return ['-p', '--model', model, '--output-format', 'json', '--dangerously-skip-permissions'];
    } else if (tools === 'research') {
      return ['-p', '--model', model, '--output-format', 'json', '--sandbox'];
    }
  }
  throw new Error(`Unsupported harness '${harness}' or tools '${tools}'`);
}

// Parse output from the harness CLI
export function parseOutput(harness, stdout, lastMessage) {
  const text = String(stdout || '');
  if (harness === 'claude-code') {
    try {
      const j = JSON.parse(text);
      return {
        ok: !j.is_error || /^error_max/.test(String(j.subtype || '')),
        capped: /^error_max/.test(String(j.subtype || '')) ? String(j.subtype) : '',
        text: j.result ?? '',
        usage: {
          input: j.usage?.input_tokens ?? 0,
          cacheRead: j.usage?.cache_read_input_tokens ?? 0,
          cacheWrite: j.usage?.cache_creation_input_tokens ?? 0,
          output: j.usage?.output_tokens ?? 0
        },
        cost: j.total_cost_usd ?? 0,
        turns: j.num_turns ?? 0,
        error: j.is_error ? String(j.result ?? 'claude error').slice(0, 200) : undefined
      };
    } catch {
      return { ok: false, error: `claude output was not JSON: ${text.slice(0, 120)}` };
    }
  } else if (harness === 'codex') {
    const lines = text.split('\n').filter(l => l.trim());
    let agentMsg = null;
    let lastUsage = null;
    let error = null;

    for (const line of lines) {
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (j.type === 'item.completed' && j.item?.type === 'agent_message') {
        agentMsg = j.item.text ?? '';
      } else if (j.type === 'turn.completed' && j.usage) {
        lastUsage = j.usage;
      } else if (j.type === 'turn.failed' || j.type === 'error') {
        error = j.error?.message ?? j.message ?? String(j.error ?? 'codex error');
      } else if (j.item?.completed?.type === 'agent_message') {
        agentMsg = j.item.completed.text;
      } else if (j.item?.message?.type === 'agent_message') {
        agentMsg = j.item.message.text ?? '';
      } else if (j.turn?.completed?.usage) {
        lastUsage = j.turn.completed.usage;
      } else if (j.turn?.failed || j.error) {
        error = j.turn?.failed?.message ?? String(j.error);
      }
    }

    if (error) {
      return { ok: false, error: error.slice(0, 200) };
    }
    // -o <file> holds the final message reliably; prefer it over the event stream
    if (lastMessage != null && String(lastMessage).trim()) agentMsg = String(lastMessage).trim();
    if (!agentMsg) {
      return { ok: false, error: 'codex produced no agent message' };
    }

    return {
      ok: true,
      text: String(agentMsg),
      usage: lastUsage ? {
        input: lastUsage.input_tokens ?? 0,
        cacheRead: lastUsage.cached_input_tokens ?? 0,
        cacheWrite: 0,
        output: lastUsage.output_tokens ?? 0
      } : { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      cost: 0,
      turns: 0,
      error: undefined
    };
  } else if (harness === 'agy') {
    try {
      const j = JSON.parse(text);
      const isErr = j.status === 'ERROR' || Boolean(j.error);
      return {
        ok: !isErr,
        text: j.response ?? '',
        usage: {
          input: j.usage?.input_tokens ?? 0,
          cacheRead: j.usage?.cache_read_tokens ?? 0,
          cacheWrite: 0,
          output: j.usage?.output_tokens ?? 0
        },
        cost: 0,
        turns: j.num_turns ?? 0,
        error: isErr ? String(j.error?.message ?? j.error ?? j.response ?? 'agy error').slice(0, 200) : undefined
      };
    } catch {
      return { ok: false, error: `agy output was not JSON: ${text.slice(0, 120)}` };
    }
  }
  throw new Error(`Unsupported harness '${harness}'`);
}

// Run an agent via the harness CLI
// lc's own claude -p children (Haiku group/verifier/triage) are short bursts: use the 5-minute prompt cache (write 1.25x
// instead of 1h = 2x). An explicit FORCE_PROMPT_CACHING_5M/1H in the environment wins. Never touches the main session.
export function childEnv(harness, env = process.env) {
  return harness === 'claude-code' && env.FORCE_PROMPT_CACHING_5M === undefined && env.FORCE_PROMPT_CACHING_1H === undefined ? { ...env, FORCE_PROMPT_CACHING_5M: '1' } : env;
}
export async function runAgent({ role = 'checker', job, prompt, cwd, model, timeoutMs = 180000, tools = 'none', commands = [], harness, maxTurns, maxBudgetUsd }) {
  // job routing (bin/route.mjs): a tool-free job routed to a local backend never reaches the Claude CLI; failure falls through to it
  if (tools === 'none' && (job || role) && !process.env.LC_NO_ROUTE) {
    const { tryLocalRoute } = await import('./route.mjs');
    const routed = await tryLocalRoute(job || role, prompt, { tools, timeoutMs });
    if (routed) return routed;
  }
  const resolved = harness ? { harness, model: model || resolveAgent(role).model } : resolveAgent(role);
  const { harness: h, model: m } = resolved;
  if (!h || !m) {
    throw new Error('Missing harness or model for role ' + role);
  }
  const binEnv = harness === 'claude-code'
    ? process.env.LC_AGENT_BIN_CLAUDE
    : harness === 'codex'
      ? process.env.LC_AGENT_BIN_CODEX
      : process.env.LC_AGENT_BIN_AGY;
  const bin = binEnv ? process.execPath : (harness === 'claude-code' ? 'claude' : harness === 'codex' ? 'codex' : 'agy');
  const args = buildArgs({ harness: h, model: m, tools, commands, maxTurns, maxBudgetUsd });
  let outFile = null;
  if (h === 'codex') {
    outFile = path.join(os.tmpdir(), `lc-codex-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    args.splice(args.length - 1, 0, '-o', outFile); // keep the trailing '-' (stdin prompt) last
  }
  const cleanup = () => { if (outFile) try { fs.rmSync(outFile, { force: true }); } catch {} };
  
  // Check for missing CLI when override path is specified
  if (binEnv) {
    const isScript = binEnv.endsWith('.mjs') || binEnv.endsWith('.js');
    if (isScript && !fs.existsSync(binEnv)) {
      return Promise.resolve({ ok: false, error: installHint(harness) });
    }
  }
  
  let child;
  let timer;

  return new Promise((resolve) => {
    try {
      fs.mkdirSync(cwd, { recursive: true });
      child = spawn(bin, binEnv ? [binEnv, ...args] : args, { cwd, env: childEnv(h), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      
      // Accumulate stdout/stderr as strings
      let out = '';
      let errOut = '';
      
      child.stdout.on('data', (c) => { out += c; });
      child.stderr.on('data', (c) => { errOut += c; });
      
      timer = setTimeout(() => {
        try { child.kill(); } catch {}
        clearTimeout(timer);
        cleanup();
        resolve({ ok: false, error: `${harness} call timed out after ${(timeoutMs / 1000).toFixed(1)}s` });
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        cleanup();
        if (err.code === 'ENOENT') {
          resolve({ ok: false, error: installHint(harness) });
        } else {
          resolve({ ok: false, error: String(err) });
        }
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          cleanup();
          const errOutStr = (errOut || out).slice(0, 200);
          resolve({ ok: false, error: `${bin} exited ${code}: ${errOutStr}` });
        } else {
          let last;
          if (outFile) try { last = fs.readFileSync(outFile, 'utf8'); } catch {}
          cleanup();
          resolve(parseOutput(harness, out, last));
        }
      });

      child.stdin.end(prompt);
    } catch (e) {
      if (child) {
        try { child.kill(); } catch {}
      }
      clearTimeout(timer);
      resolve({ ok: false, error: String(e) });
    }
  });
}

// Module-level variable for agent runner override
let agentRunner = null;

// Test hook to override runAgent
export function setAgentRunner(fn) {
  agentRunner = fn;
}

// Install hint for a harness
export function installHint(harness) {
  if (harness === 'claude-code') {
    return 'Install: npm install -g @anthropic-ai/claude-code, or switch provider: lc config profile openai';
  } else if (harness === 'codex') {
    return 'Install: npm install -g @openai/codex, or switch provider: lc config profile anthropic';
  } else if (harness === 'agy') {
    return 'Install Antigravity CLI (agy) from https://antigravity.google, or switch provider: lc config profile anthropic';
  }
  return '';
}
