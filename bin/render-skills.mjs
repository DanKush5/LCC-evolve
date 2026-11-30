// bin/render-skills.mjs: render skill templates into harness skill folders
// Codex facts (verified 2026-11-24): user skills live in $HOME/.agents/skills/<name>/SKILL.md
// (https://learn.chatgpt.com/docs/build-skills); custom subagents are TOML files in ~/.codex/agents/
// (https://learn.chatgpt.com/docs/agent-configuration/subagents); global instructions are ~/.codex/AGENTS.md
// (https://learn.chatgpt.com/docs/agent-configuration/agents-md). CODEX_HOME overrides ~/.codex.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { resolveConfig, HOME, readJson } from './config.mjs';

const KNOWN_HARNESS = new Set(['claude-code', 'codex', 'agy']);

const KNOWN_VARS = new Set(['LC_HOME', 'SKILL_ROOT', 'ARCHITECT', 'LEAD', 'CHECKER', 'HARNESS', 'LEAD_SPAWN']);

export function renderVars(harness, cfg, root) {
  const LC_HOME = cfg.home.replace(/\\/g, '/');
  const ARCHITECT = cfg.agents.architect ?? '';
  const LEAD = cfg.agents.lead ?? '';
  const CHECKER = cfg.agents.checker ?? '';
  const HARNESS = harness === 'claude-code' ? 'Claude Code' : harness === 'codex' ? 'Codex CLI' : 'Antigravity CLI';
  const LEAD_SPAWN = harness === 'claude-code'
    ? `Agent tool with model: "${LEAD}"`
    : harness === 'codex'
      ? `ask Codex to spawn the \`lc-lead\` subagent with the brief file path (one subagent per lead; it runs on ${LEAD})`
      : `use \`invoke_subagent\` (or ask Antigravity to spawn a subagent with \`${root.split(path.sep).join('/')}/local-coder/LEAD.md\` and the brief file path; it runs on ${LEAD})`;
  return { LC_HOME, SKILL_ROOT: root.split(path.sep).join('/'), ARCHITECT, LEAD, CHECKER, HARNESS, LEAD_SPAWN };
}

export function renderText(text, vars, label) {
  const result = text.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    if (!KNOWN_VARS.has(name)) {
      throw new Error(`Unknown placeholder {{${name}}} in renderText (label: ${label})`);
    }
    return vars[name];
  });
  return result;
}

export function skillDirs(home) {
  const skillDir = path.join(home, 'skill');
  if (!fs.existsSync(skillDir)) return [];
  return fs.readdirSync(skillDir).filter(name => name !== '.' && name !== '..' && !name.startsWith('.') && name !== 'agents');
}

function hashTree(dir) {
  const lines = [];
  function visit(dirPath, base) {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const e of entries) {
      const fullPath = path.join(dirPath, e.name);
      const relPath = path.join(base, e.name);
      if (e.isDirectory()) {
        visit(fullPath, relPath);
      } else {
        const content = fs.readFileSync(fullPath, 'utf8');
        lines.push(`${relPath}\n${content}`);
      }
    }
  }
  visit(dir, '.');
  const sorted = lines.sort();
  const hash = crypto.createHash('sha256');
  for (const line of sorted) hash.update(line);
  return hash.digest('hex');
}

export function targetRoot(harness, homeDir) {
  if (harness === 'claude-code') {
    return path.join(homeDir, '.claude', 'skills');
  }
  if (harness === 'codex' || harness === 'agy') {
    return path.join(homeDir, '.agents', 'skills');
  }
  throw new Error(`Unknown harness: ${harness}`);
}

function isRenderedMarker(destDir) {
  const marker = path.join(destDir, '.lc-kit-rendered');
  return fs.existsSync(marker) && fs.statSync(marker).isFile();
}

function readMarker(destDir) {
  const marker = path.join(destDir, '.lc-kit-rendered');
  try {
    return readJson(marker, null);
  } catch {
    // If marker exists but is corrupted/unreadable, return null to force re-render
    return null;
  }
}

function clearDir(destDir, dryRun) {
  if (fs.lstatSync(destDir).isSymbolicLink()) throw new Error("refusing to clear through a link: " + destDir);
  if (dryRun) return;
  const entries = fs.readdirSync(destDir, { withFileTypes: true });
  for (const e of entries) {
    const fullPath = path.join(destDir, e.name);
    if (e.isDirectory()) {
      fs.rmSync(fullPath, { recursive: true, force: true });
    } else {
      fs.rmSync(fullPath, { force: true });
    }
  }
  if (!dryRun) {
    fs.rmSync(path.join(destDir, '.lc-kit-rendered'), { force: true });
  }
}

export function renderSkill({ srcDir, destDir, vars, harness, dryRun, force }) {
  const destStat = fs.lstatSync(destDir, { throwIfNoEntry: false });
  const destExists = destStat != null && (destStat.isFile() || destStat.isDirectory() || destStat.isSymbolicLink());

  // If dest is a real directory (not rendered marker), refuse unless force
  if (destExists && !isRenderedMarker(destDir)) {
    if (force && dryRun) return { action: "updated" };
    if (force) {
      if (destStat.isSymbolicLink()) {
        fs.unlinkSync(destDir);
      } else {
        fs.rmSync(destDir, { recursive: true, force: true });
      }
    } else {
      return { action: 'refused', reason: 'exists and was not rendered by lc-kit (junction/real folder); re-run with --force to replace, or remove it yourself' };
    }
  }

  // If marker exists, check if source hash matches
  if (isRenderedMarker(destDir)) {
    const marker = readMarker(destDir);
    if (marker === null) {
      // Corrupted marker, force re-render
      clearDir(destDir, dryRun);
    } else {
      const key = hashTree(srcDir) + '|' + JSON.stringify(vars);
      if (marker.source === key && marker.harness === harness) {
        return { action: 'unchanged' };
      } else {
        // Remove stale files and re-render
        clearDir(destDir, dryRun);
      }
    }
  }

  // Copy/render files
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const e of srcEntries) {
    const srcPath = path.join(srcDir, e.name);
    const destPath = path.join(destDir, e.name);
    if (e.isDirectory()) {
      copyRendered(srcPath, destPath, vars, harness, dryRun, force);
    } else {
      const ext = path.extname(e.name).toLowerCase();
      const renderable = ['.md', '.txt', '.json', '.mjs'].includes(ext);
      let content;
      if (renderable) {
        content = fs.readFileSync(srcPath, 'utf8');
        content = renderText(content, vars, e.name);
      } else {
        content = fs.readFileSync(srcPath, 'utf8');
      }
      if (!dryRun) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, content, 'utf8');
      }
    }
  }

  // Write marker
  if (!dryRun) {
    const marker = path.join(destDir, '.lc-kit-rendered');
    const key = hashTree(srcDir) + '|' + JSON.stringify(vars);
    const markerData = { source: key, harness, rendered: new Date().toISOString() };
    fs.writeFileSync(marker, JSON.stringify(markerData, null, 2) + '\n');
  }

  return { action: dryRun ? 'unchanged' : 'created' };
}

function copyRendered(srcDir, destDir, vars, harness, dryRun, force) {
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const e of srcEntries) {
    const srcPath = path.join(srcDir, e.name);
    const destPath = path.join(destDir, e.name);
    if (e.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true });
      copyRendered(srcPath, destPath, vars, harness, dryRun, force);
    } else {
      const ext = path.extname(e.name).toLowerCase();
      const renderable = ['.md', '.txt', '.json', '.mjs'].includes(ext);
      let content;
      if (renderable) {
        content = fs.readFileSync(srcPath, 'utf8');
        content = renderText(content, vars, e.name);
      } else {
        content = fs.readFileSync(srcPath, 'utf8');
      }
      if (!dryRun) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, content, 'utf8');
      }
    }
  }
}

function removeSkills({ names, root, dryRun }) {
  for (const name of names) {
    const dir = path.join(root, name);
    if (!fs.existsSync(dir)) {
      console.log(`skipped ${name} (not found)`);
      continue;
    }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory()) {
      console.log(`skipped ${name} (not a directory)`);
      continue;
    }
    if (!isRenderedMarker(dir)) {
      console.log(`skipped ${name} (no marker)`);
      continue;
    }
    if (!dryRun) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log(`removed ${name}`);
  }
}

const TOML_MARKER = '# lc-kit-rendered (managed by lc-kit; do not edit, re-run render-skills)';

function codexAgentsDir(homeDir, flags) {
  if (process.env.CODEX_HOME && !flags.home) return path.join(process.env.CODEX_HOME, 'agents');
  return path.join(homeDir, '.codex', 'agents');
}

function tomlStr(s) {
  return JSON.stringify(String(s));
}

function agentSpecs(cfg, skillRoot) {
  const leadMd = skillRoot.split('\\').join('/') + '/local-coder/LEAD.md';
  return [
    {
      file: 'lc-lead.toml', name: 'lc-lead', model: cfg.agents.lead,
      description: 'lc section lead: runs local-model (lc) waves for one section of a large job and verifies them.',
      instructions: `Read and follow ${leadMd}; your brief path is in the user message. Report back concisely when done.`
    },
    {
      file: 'lc-architect.toml', name: 'lc-architect', model: cfg.agents.architect,
      description: 'Architect for a bounded planning, escalation or final-review call from the main manager.',
      instructions: `Follow ${skillRoot.split('\\').join('/')}/local-coder/ARCHITECT.md. Read only the named packet. Write the decision and its reason to the named job files. Return to the manager.`
    },
    {
      file: 'lc-checker.toml', name: 'lc-checker', model: cfg.agents.checker,
      description: 'lc checker: read-only reviewer that verifies a diff or result and reports findings.',
      instructions: 'You are a read-only reviewer. Do not modify files. Inspect the diff or files named in the user message, run only read-only checks, and report concrete findings (file, line, why) or "no issues".'
    }
  ];
}

function renderAgentToml(spec) {
  const lines = [TOML_MARKER, `name = ${tomlStr(spec.name)}`, `description = ${tomlStr(spec.description)}`];
  if (spec.model) lines.push(`model = ${tomlStr(spec.model)}`);
  lines.push(`developer_instructions = ${tomlStr(spec.instructions)}`, '');
  return lines.join('\n');
}

function isOurToml(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n')[0].trim() === TOML_MARKER; } catch { return false; }
}

function renderAgents({ specs, dir, dryRun, force }) {
  let refused = false;
  for (const spec of specs) {
    const dest = path.join(dir, spec.file);
    const content = renderAgentToml(spec);
    const exists = fs.existsSync(dest);
    let action;
    if (exists && !isOurToml(dest) && !force) {
      action = 'refused';
      refused = true;
    } else if (exists && fs.readFileSync(dest, 'utf8') === content) {
      action = 'unchanged';
    } else {
      action = exists ? 'updated' : 'created';
      if (!dryRun) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(dest, content, 'utf8');
      }
    }
    console.log(`${action} agent ${spec.name} -> ${dest}${action === 'refused' ? ' (exists and was not rendered by lc-kit; re-run with --force to replace)' : ''}`);
  }
  return refused;
}

function removeAgents({ specs, dir, dryRun }) {
  for (const spec of specs) {
    const dest = path.join(dir, spec.file);
    if (!fs.existsSync(dest)) { console.log(`skipped agent ${spec.name} (not found)`); continue; }
    if (!isOurToml(dest)) { console.log(`skipped agent ${spec.name} (no marker)`); continue; }
    if (!dryRun) fs.rmSync(dest, { force: true });
    console.log(`removed agent ${spec.name}`);
  }
}

function instructionBlock(harness, vars) {
  const block = `# local-coder (lc) rules

The local worker model and its CLI \`lc\` live in \`{{LC_HOME}}\`. Use it for tedious/long coding work.

## Large jobs
- Start the main session on \`{{LEAD}}\` and follow MANAGER.md. The manager spawns each section lead via {{LEAD_SPAWN}}.
- Call a fresh \`{{ARCHITECT}}\` child for initial scope and design, decision triggers and final review under ref/ARCH-CALL.md.
- checker model \`{{CHECKER}}\` is called by lc itself

## Multi-agent rule
- \`lc board\`
- \`lc claim <path> --agent <name>\`
- \`lc release --all --agent <name>\`

## Never poll
- \`lc wait\`

## Token rules
- \`lc ask\` instead of reading code
- \`lc digest\`

## Skills
- Point to \`{{SKILL_ROOT}}/local-coder/SKILL.md\`
- For Codex: skills dir is \`~/.agents/skills (custom agents: ~/.codex/agents)\`
- For Antigravity: skills dir is \`~/.agents/skills\` (discovered automatically)
`;
  return renderText(block, vars, 'instructionBlock');
}

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--harness' && argv[i + 1]) { flags.harness = argv[++i]; }
    else if (argv[i] === '--dry-run') flags.dryRun = true;
    else if (argv[i] === '--remove') flags.remove = true;
    else if (argv[i] === '--force') flags.force = true;
    else if (argv[i] === '--home' && argv[i + 1]) { flags.home = argv[++i]; }
    else if (argv[i] === '--lc-home' && argv[i + 1]) { flags.lcHome = argv[++i]; }
    else if (argv[i] === '--docs-dir' && argv[i + 1]) { flags.docsDir = argv[++i]; }
  }
  return flags;
}

export async function main(argv) {
  const flags = parseArgs(argv);
  // LC home comes from resolveConfig() without home option; --home is the USER HOME for skills.
  const cfg = resolveConfig();
  const harness = flags.harness || cfg.harness || 'claude-code';

  // Check harness before any path/render work that could throw
  if (!KNOWN_HARNESS.has(harness)) {
    console.error(`Unknown harness "${harness}". Valid: claude-code, codex, agy`);
    return 2;
  }

  const userHome = flags.home || process.env.USERPROFILE || process.env.HOME || os.homedir();
  if (cfg.harness && harness !== cfg.harness) console.warn(`warning: profile "${cfg.profile}" is for ${cfg.harness} but you render for ${harness}; agent models (${cfg.agents.lead}) may not exist there. Run: lc config profile <name> first.`);
  const root = targetRoot(harness, userHome);
  const vars = renderVars(harness, cfg, root);
  // skill templates live in the lc home (repo); --home only picks where the rendered skills go
  const lcHome = flags.lcHome || cfg.home;
  const names = skillDirs(lcHome);

  if (flags.remove) {
    removeSkills({ names, root, dryRun: flags.dryRun });
    if (harness === 'codex') removeAgents({ specs: agentSpecs(cfg, root), dir: codexAgentsDir(userHome, flags), dryRun: flags.dryRun });
    return 0;
  }

  let refused = false;
  for (const name of names) {
    const srcDir = path.join(lcHome, 'skill', name);
    const destDir = path.join(root, name);
    const result = renderSkill({ srcDir, destDir, vars, harness, dryRun: flags.dryRun, force: flags.force });
    console.log(`${result.action} ${name} -> ${destDir}${result.reason ? ` (${result.reason})` : ''}`);
    if (result.action === 'refused') {
      refused = true;
    }
  }

  if (harness === 'codex') {
    if (renderAgents({ specs: agentSpecs(cfg, root), dir: codexAgentsDir(userHome, flags), dryRun: flags.dryRun, force: flags.force })) refused = true;
  }

  // Write instruction block
  if (!flags.dryRun) {
    const docsDir = flags.docsDir || path.join(cfg.home, 'state');
    const instrFile = path.join(docsDir, `agent-instructions.${harness}.md`);
    fs.mkdirSync(path.dirname(instrFile), { recursive: true });
    const instrContent = instructionBlock(harness, vars);
    fs.writeFileSync(instrFile, instrContent, 'utf8');
    console.log(`Wrote ${instrFile}`);
    if (harness === 'codex') {
      console.log(`Paste it into ~/.codex/AGENTS.md`);
    } else if (harness === 'agy') {
      console.log(`Paste it into ~/.gemini/GEMINI.md (or workspace GEMINI.md)`);
    } else {
      console.log(`Paste it into ~/.claude/CLAUDE.md`);
    }
  }

  if (refused) {
    console.log('Re-run with --force to replace them.');
    return 1;
  }
  return 0;
}
