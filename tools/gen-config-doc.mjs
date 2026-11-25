// Generate docs/CONFIG.md from config/schema.json and config/defaults.json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getKey, leaves } from '../bin/config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HOME = path.resolve(__dirname, '..');

const SCHEMA = path.join(HOME, 'config', 'schema.json');
const DEFAULTS = path.join(HOME, 'config', 'defaults.json');
const OUTPUT = path.join(HOME, 'docs', 'CONFIG.md');

// Hand-written intro: merge order and subsections
const INTRO = `# Configuration Reference

Effective config = deep merge, later wins:
1. config/defaults.json
2. the chosen model's entry in config/models.json (server/roles hints)
3. config/profiles/<profile>.json (agents, harness)
4. user.json \`calibration.values\` (written by \`lc calibrate\`)
5. user.json overrides
6. \`LC_CFG\` env JSON (per process)

Objects merge recursively; arrays and scalars replace.

Subsections:
- \`auto\` values: a leaf may be \`auto\`; calibration replaces it; a conservative fallback applies when never calibrated
- \`Locks\`: \`locked\` list in user.json: calibration never changes those keys; \`lc config lock/unlock\`
- \`Limits\`: \`limits.maxVramPct\`/ \`maxRamPct\`/... hard caps for calibration and RAM-hungry features
- \`Orchestration formulas\` (auto values, from bin/config.mjs): activeTasks = coordination.maxActiveTasks, auto = max(1, round(parallel*2/3)); leads = clamp(ceil(activeTasks*1.5/3), 1, maxLeads), maxLeads default 6; parallelWaves = 2; tasksPerWave = clamp(ceil(activeTasks*1.5/leads/parallelWaves), minTasksPerWave, maxTasksPerWave), defaults 2 and 6
- \`GPU capacity\`: server.ctx = 16384*parallel; server.parallel = 2 when never calibrated; server.threads = max(1, min(cores, limits.maxThreads or cores)); server.cacheRamMB = max(0, min(24576, floor(RAM_MB*0.25))); power.recycleAboveGB = max(4, round(RAM_GB*0.58)); power.recycleGrowthGB = max(2, round(RAM_GB*0.1)); server.backend = cuda on NVIDIA, else cpu
- \`Commands\`: \`lc config get|set|unset|lock|unlock|profile|path|validate|import\`; plain \`lc config\` shows each value's source
`;

/**
 * Get a type label for documentation.
 */
function typeLabel(def) {
  if (!def.type) return 'any';
  switch (def.type) {
    case 'enum': return def.options?.join(', ') || 'enum';
    case 'array': return 'list';
    case 'list': return 'list';
    case 'int': return 'integer';
    case 'bool': return 'boolean';
    case 'path': return 'path';
    default: return def.type;
  }
}

/**
 * Get the default value for a dotted key from defaults.json.
 */
function getDefault(defKey, defaults) {
  const d = getKey(defaults, defKey);
  if (d === undefined) {
    return '-';
  }
  // Check if it's an auto value
  if (d === 'auto') {
    const fallback = FORMULAS[defKey];
    return fallback ? `auto (fallback: ${fallback})` : 'auto';
  }
  return typeof d === 'object' && d !== null ? JSON.stringify(d) : String(d);
}

// Static formula definitions from bin/config.mjs autoFallbacks()
const FORMULAS = {
  'orchestration.leads': 'clamp(ceil(activeTasks*1.5/3), 1, maxLeads), maxLeads default 6',
  'orchestration.tasksPerWave': 'clamp(ceil(activeTasks*1.5/leads/parallelWaves), minTasksPerWave, maxTasksPerWave)',
  'orchestration.parallelWaves': '2',
  'coordination.maxActiveTasks': 'max(1, round(parallel*2/3))',
  'server.ctx': '16384*parallel',
  'server.parallel': '2 when never calibrated',
  'server.batch': '2048',
  'server.ubatch': '512',
  'server.threads': 'max(1, min(cores, maxThreads or cores))',
  'server.cacheRamMB': 'max(0, min(24576, floor(RAM_MB*0.25)))',
  'power.recycleAboveGB': 'max(4, round(RAM_GB*0.58))',
  'power.recycleGrowthGB': 'max(2, round(RAM_GB*0.1))',
  'server.backend': 'cuda on NVIDIA, else cpu',
};

/**
 * Get the formula text for a key.
 */
function getFormula(defKey) {
  return FORMULAS[defKey] || '';
}

export function main(check = false) {
  const schema = JSON.parse(fs.readFileSync(SCHEMA, 'utf8'));
  const defaults = JSON.parse(fs.readFileSync(DEFAULTS, 'utf8'));

  const groups = schema.groups;
  const keys = schema.keys;

  let md = INTRO;

  for (const group of groups) {
    md += `\n## ${group}\n\n`;
    md += `| key | default | type/options | what it does |\n`;
    md += `|-----|---------|--------------|-------------|\n`;

    // Collect all keys for this group
    const groupKeys = [];
    for (const [defKey, def] of Object.entries(keys)) {
      if (def.group === group) {
        const d = getDefault(defKey, defaults);
        const tl = typeLabel(def);
        const formula = getFormula(defKey);
        const help = [(def.help || '').replace(/\.$/, ''), formula ? `Formula: \`${formula}\`` : ''].filter(Boolean).join('. ');
        groupKeys.push(`${defKey} | ${d} | ${tl} | ${help}`);
      }
    }

    for (const line of groupKeys) {
      md += `| ${line} |\n`;
    }

    md += '\n';
  }

  // Other keys: defaults not in schema
  md += `\n## Other keys\n\n`;
  md += `| key | default | type/options | what it does |\n`;
  md += `|-----|---------|--------------|-------------|\n`;

  for (const [key, d] of Object.entries(leaves(defaults))) {
    if (!(key in keys) && !Object.keys(keys).some(k => k.startsWith(key + '.'))) {
      md += `| ${key} | ${String(d)} | any | (not in schema) |\n`;
    }
  }

  if (check) {
    if (!fs.existsSync(OUTPUT)) {
      console.error('docs/CONFIG.md does not exist');
      process.exit(1);
    }
    const existing = fs.readFileSync(OUTPUT, 'utf8');
    if (existing !== md) {
      console.error('docs/CONFIG.md is out of date');
      process.exit(1);
    }
    console.log('docs/CONFIG.md is up to date');
    process.exit(0);
  }

  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, md);
  console.log('Generated docs/CONFIG.md');
}

main(process.argv[2] === '--check');
