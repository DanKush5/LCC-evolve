# Configuration Reference

Effective config = deep merge, later wins:
1. config/defaults.json
2. the chosen model's entry in config/models.json (server/roles hints)
3. config/profiles/<profile>.json (agents, harness)
4. user.json `calibration.values` (written by `lc calibrate`)
5. user.json overrides
6. `LC_CFG` env JSON (per process)

Objects merge recursively; arrays and scalars replace.

Subsections:
- `auto` values: a leaf may be `auto`; calibration replaces it; a conservative fallback applies when never calibrated
- `Locks`: `locked` list in user.json: calibration never changes those keys; `lc config lock/unlock`
- `Limits`: `limits.maxVramPct`/ `maxRamPct`/... hard caps for calibration and RAM-hungry features
- `Orchestration formulas` (auto values, from bin/config.mjs): activeTasks = coordination.maxActiveTasks, auto = max(1, round(parallel*2/3)); leads = clamp(ceil(activeTasks*1.5/3), 1, maxLeads), maxLeads default 6; parallelWaves = 2; tasksPerWave = clamp(ceil(activeTasks*1.5/leads/parallelWaves), minTasksPerWave, maxTasksPerWave), defaults 2 and 6
- `GPU capacity`: server.ctx = 16384*parallel; server.parallel = 2 when never calibrated; server.threads = max(1, min(cores, limits.maxThreads or cores)); server.cacheRamMB = max(0, min(24576, floor(RAM_MB*0.25))); power.recycleAboveGB = max(4, round(RAM_GB*0.58)); power.recycleGrowthGB = max(2, round(RAM_GB*0.1)); server.backend = cuda on NVIDIA, else cpu
- `Commands`: `lc config get|set|unset|lock|unlock|profile|path|validate|import`; plain `lc config` shows each value's source

## Accounts & agents

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| profile | anthropic | anthropic, openai, google | The AI provider profile to use for code generation |
| harness | claude-code | claude-code, codex, agy | The selected provider profile determines the harness |
| agents.architect | null | string | The architect agent to use for planning and design |
| agents.lead | null | string | The lead agent to use for coordinating work |
| agents.checker | null | string | The checker agent to use for reviewing outputs |


## Local model

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| roles | {"coder":{"prompt":"prompts/coder.md","think":"auto","temperature":0.6,"top_p":0.95,"top_k":20,"max_tokens":24000},"fixer":{"prompt":"prompts/fixer.md","think":true,"temperature":0.6,"top_p":0.95,"top_k":20,"max_tokens":24000},"tester":{"prompt":"prompts/tester.md","think":"auto","temperature":0.6,"top_p":0.95,"top_k":20,"max_tokens":24000},"reviewer":{"prompt":"prompts/reviewer.md","think":true,"temperature":0.6,"top_p":0.95,"top_k":20,"max_tokens":8000},"scout":{"prompt":"prompts/scout.md","think":true,"temperature":0.6,"top_p":0.95,"top_k":20,"max_tokens":8000},"planner":{"prompt":"prompts/planner.md","think":true,"temperature":0.6,"top_p":0.95,"top_k":20,"max_tokens":20000},"memory":{"prompt":"prompts/memory.md","think":true,"temperature":0.4,"top_p":0.9,"top_k":20,"max_tokens":6000},"builder":{"prompt":"prompts/builder.md","think":true,"temperature":0.4,"top_p":0.9,"top_k":20,"max_tokens":6000},"analyst":{"prompt":"prompts/analyst.md","think":true,"temperature":0.5,"top_p":0.9,"top_k":20,"max_tokens":8000},"qa":{"prompt":"prompts/qa.md","think":true,"temperature":0.4,"top_p":0.9,"top_k":20,"max_tokens":8000},"vmtest":{"prompt":"prompts/vmtest.md","think":true,"temperature":0.4,"top_p":0.9,"top_k":20,"max_tokens":8000},"browsertest":{"prompt":"prompts/browsertest.md","think":true,"temperature":0.4,"top_p":0.9,"top_k":20,"max_tokens":8000},"hunter":{"prompt":"prompts/hunter.md","think":true,"temperature":0.7,"top_p":0.95,"top_k":40,"max_tokens":12000},"attacker":{"prompt":"prompts/attacker.md","think":true,"temperature":0.6,"top_p":0.95,"top_k":40,"max_tokens":12000},"judge":{"prompt":"prompts/judge.md","think":true,"temperature":0.4,"top_p":0.9,"top_k":20,"max_tokens":12000},"citer":{"prompt":"prompts/citer.md","think":false,"temperature":0.2,"top_p":0.9,"top_k":20,"max_tokens":600},"reporter":{"prompt":"prompts/reporter.md","think":false,"temperature":0.3,"top_p":0.9,"top_k":20,"max_tokens":3000},"sectioner":{"prompt":"prompts/sectioner.md","think":false,"temperature":0.3,"top_p":0.9,"top_k":20,"max_tokens":4000}} | map | Sampling and prompts by role. Temperatures from 0.2 to 0.4 favor precise checks, and 0.5 to 0.7 allow more variety in drafts. Values above 1 can reduce accuracy |


## GPU & server

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| server.exe | runtime/llama.cpp/llama-server.exe | path | Path to the llama-server executable |
| server.backend | auto (fallback: cuda on NVIDIA, else cpu) | auto, cuda, cpu | The backend to use for serving the model. Formula: `cuda on NVIDIA, else cpu` |
| server.model | ornith-1.5-9b | string | The model to load for inference |
| server.host | 127.0.0.1 | string | The host address for the server |
| server.port | 8088 | integer | The port number for the server |
| server.ctx | auto (fallback: 16384*parallel) | integer | Total model context in tokens. A larger context fits longer requests and consumes more KV-cache memory. Formula: `16384*parallel` |
| server.parallel | auto (fallback: 2 when never calibrated) | integer | Concurrent model slots. More slots serve more requests and divide the available context among them. Formula: `2 when never calibrated` |
| server.threads | auto (fallback: max(1, min(cores, maxThreads or cores))) | integer | CPU threads available to the model. Fewer leave capacity for other applications. Formula: `max(1, min(cores, maxThreads or cores))` |
| server.ngl | 99 | integer | The number of layers to offload to GPU |
| server.flashAttn | on | on, off, auto | Whether to use flash attention for faster inference |
| server.batch | auto (fallback: 2048) | integer | Maximum logical tokens processed in a batch. Larger batches can improve prompt processing at the cost of memory. Formula: `2048` |
| server.ubatch | auto (fallback: 512) | integer | Physical microbatch size in tokens. Lower it to reduce working memory during prompt processing. Formula: `512` |
| server.kvUnified | true | boolean | Whether to use unified KV cache |
| server.cacheTypeK | q8_0 | f16, q8_0, q4_0 | KV cache precision. f16 retains the most detail, q8_0 uses about half the memory, and q4_0 trades precision for a smaller cache |
| server.cacheTypeV | q8_0 | f16, q8_0, q4_0 | KV cache precision. f16 retains the most detail, q8_0 uses about half the memory, and q4_0 trades precision for a smaller cache |
| server.cacheRamMB | auto (fallback: max(0, min(24576, floor(RAM_MB*0.25)))) | integer | The amount of RAM to use for KV cache in MB. Formula: `max(0, min(24576, floor(RAM_MB*0.25)))` |
| server.reasoningBudget | -1 | integer | The reasoning budget in tokens |
| server.prio | 2 | integer | The priority level for the server |
| server.extraArgs | ["--jinja","--offline","--no-webui","--no-ui-mcp-proxy"] | list | Additional arguments passed to the server |
| server.startTimeoutSec | 240 | integer | The timeout in seconds for starting the server |
| server.env | {} | map | Environment variables passed to the server |
| server.vision | false | boolean | Whether to enable vision processing |
| server.cacheReuseTokens | 0 | integer | Minimum matching chunk in tokens to reuse by shifting the prompt cache. Zero disables shifting. Smaller chunks may help repeated prompts |


## Limits

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| limits.maxVramPct | 85 | integer | Share of GPU memory calibration may allocate. Lower it to leave room for games or rendering. The smaller of this budget and the MB limit wins |
| limits.maxVramMB | null | integer | Absolute calibration budget in MB. Leave empty to use the percentage limit alone. When both limits are set, the smaller budget wins |
| limits.maxRamPct | 50 | integer | The maximum percentage of total system RAM to use |
| limits.reserveRamMB | 6144 | integer | The amount of total system RAM to reserve in MB for system stability |
| limits.maxCpuPct | 85 | integer | The maximum percentage of total CPU capacity to use |
| limits.maxThreads | null | integer | The maximum number of CPU threads to use |


## Calibration

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| locked | - | list | Keys that should not be changed during calibration |


## Workers & queue

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| orchestration.leads | auto (fallback: clamp(ceil(activeTasks*1.5/3), 1, maxLeads), maxLeads default 6) | integer | The number of lead agents to use. Formula: `clamp(ceil(activeTasks*1.5/3), 1, maxLeads), maxLeads default 6` |
| orchestration.maxLeads | 6 | integer | The maximum number of lead agents to use |
| orchestration.tasksPerWave | auto (fallback: clamp(ceil(activeTasks*1.5/leads/parallelWaves), minTasksPerWave, maxTasksPerWave)) | integer | The number of tasks per wave. Formula: `clamp(ceil(activeTasks*1.5/leads/parallelWaves), minTasksPerWave, maxTasksPerWave)` |
| orchestration.minTasksPerWave | 2 | integer | The minimum number of tasks per wave |
| orchestration.maxTasksPerWave | 6 | integer | The maximum number of tasks per wave |
| orchestration.parallelWaves | auto (fallback: 2) | integer | The number of parallel waves. Formula: `2` |
| coordination.maxActiveTasks | auto (fallback: max(1, round(parallel*2/3))) | integer | The maximum number of active tasks. Formula: `max(1, round(parallel*2/3))` |
| coordination.maxPerAgentWhenBusy | 4 | integer | The maximum tasks per agent when busy |
| coordination.claimTtlMin | 45 | integer | Minutes a file claim stays valid since the owning agent last reported activity. A shorter interval releases abandoned files sooner |
| coordination.handShareWarn | 0.25 | number | The hand share fraction (0 to 1) above which a warning is shown |
| coordination.handLinesAllowance | 15 | integer | The number of lines for hand allowance |
| coordination.noTaskWarnMin | 5 | integer | The minimum time to warn about no task |
| coordination.kvAdmission.enabled | true | boolean | Whether KV admission control is enabled |
| coordination.kvAdmission.poolPct | 0.85 | number | The KV pool fraction (0 to 1) at which admission starts to limit requests |
| coordination.kvAdmission.hardPct | 0.95 | number | The KV fraction (0 to 1) at which admission hard-rejects new requests |
| coordination.kvAdmission.reserveTokens | 20000 | integer | The number of tokens to reserve for KV admission |
| requestTimeoutSec | 10800 | integer | The timeout in seconds for requests |


## Loop

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| loop | v4 | v5, v4, v3, v2 | Choose how a local edit is written and reviewed. The default compares candidates with a judge |
| loopV5.writerMaxTokens | 32000 | integer | Maximum tokens for the single v5 writer |
| loopV5.writerExploreCalls | 30 | integer | How many repo reads the v5 writer may make |
| loopV5.graceReads | 6 | integer | Tool calls in a closing answer that are served as reads instead of failing |
| loopV5.temperature | 0.6 | number | Randomness of word choice. Lower values give repeatable edits. Higher values produce more varied drafts |
| loopV5.fixRounds | 1 | integer | Writer fix rounds after failing checks |
| loopV5.maxChainTokens | 300000 | integer | Local token budget per v5 task |
| loopV5.maxAttempts | 3 | integer | Repeated failures before a task stops |
| loopV5.cards | true | boolean | Attach repo knowledge cards from .lc/know/ by path |
| loopV5.cardsMaxChars | 5000 | integer | Maximum characters of attached cards |
| loopV5.haikuGroup | true | boolean | One checker pass per group of diffs that reviews and edits drafts |
| loopV5.groupMax | 5 | integer | Maximum tasks per checker group |
| loopV5.groupWindowSec | 60 | integer | Seconds finished tasks wait to be batched into one checker pass (no wave barrier) |
| loopV5.groupTimeoutSec | 900 | integer | Seconds allowed for one checker group pass |
| loopV5.groupMaxDiffChars | 60000 | integer | Maximum diff characters sent to a checker group |
| loopV4.candidates | 2 | integer | The number of candidate responses to generate |
| loopV4.smallCandidates | 1 | integer | The number of small candidate responses to generate |
| loopV4.retryCandidates | 3 | integer | The number of retry candidate responses to generate |
| loopV4.maxRounds | 2 | integer | The maximum number of rounds in the loop |
| loopV4.judgePatchMaxLines | 40 | integer | The maximum number of lines for the judge patch |
| loopV4.maxChainTokens | 400000 | integer | The maximum number of tokens in the chain |
| loopV4.temperatures | [0.6,0.85,0.45] | list | Sampling temperatures cycled across writer candidates. Each number controls variation for one candidate |
| loopV4.writerMaxTokens | 32000 | integer | The maximum number of tokens for the writer |
| loopV4.writerExploreCalls | 10 | integer | The number of exploration calls the writer can make |
| loopV4.topUpCalls | 4 | integer | The number of top-up calls allowed |
| loopV4.sharedScout | true | boolean | Whether to share the scout role across candidates |
| loopV4.citer | true | boolean | Whether to use the citer role |
| loopV4.citerMaxTokens | 600 | integer | The maximum number of tokens for the citer |
| loopV4.maxAttempts | 3 | integer | The maximum number of attempts before giving up |
| reviewByDefault | true | boolean | Whether to enable review by default |
| autofix | true | boolean | Whether to enable automatic fixes |
| check.slotsPerVm | 8 | integer | The number of parallel check slots per VM |
| check.timeoutSec | 300 | integer | The timeout in seconds for checks |
| check.maxRounds | 2 | integer | The maximum number of check rounds |
| check.maxRuns | 6 | integer | Maximum test command executions in one check session. The checker ends the session when its execution budget is exhausted |
| check.maxOutputChars | 6000 | integer | The maximum number of characters for check output |
| check.maxFileMB | 3 | integer | The maximum file size in MB for checks |
| check.selfTest | true | boolean | Whether to enable self-tests for checks |
| check.selfTestRuns | 4 | integer | The number of self-test runs to perform |
| check.maxRunsPerVm | 3 | integer | Maximum commands that can execute at the same time on one check VM. Other commands wait for a free execution slot |
| check.idleStopMin | 5 | integer | The minimum idle time in minutes before stopping checks |
| report | true | boolean | Whether to enable report generation |


## Exploration

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| explore.defaultOn | true | boolean | Whether exploration is enabled by default |
| explore.maxCalls | 14 | integer | The maximum number of exploration calls allowed |
| explore.maxReadLines | 400 | integer | The maximum number of lines to read during exploration |
| explore.maxChars | 60000 | integer | The maximum number of characters for exploration output |
| explore.maxGrepHits | 60 | integer | The maximum number of grep hits allowed during exploration |
| explore.bigFileLines | 600 | integer | The number of lines to read from big files during exploration |
| explore.bigReadLines | 200 | integer | The number of lines to read from big files during exploration |
| explore.defaultReadLines | 120 | integer | The default number of lines to read during exploration |
| explore.maxSymbolLines | 200 | integer | The maximum number of lines for symbol definitions |


## Memory & library

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| memory.enabled | true | boolean | Whether memory is enabled |
| memory.autoLearn | true | boolean | Whether memory auto-learns from interactions |
| memory.maxPromptChars | 4000 | integer | The maximum number of characters in memory prompts |
| memory.maxEntriesPerFile | 40 | integer | The maximum number of memory entries per file |
| memory.maxFiles | 60 | integer | The maximum number of memory files to keep |
| memory.maxEntryChars | 400 | integer | The maximum number of characters per memory entry |
| memory.version | 2 | integer | The memory format version |
| library.autoLibrarian | true | boolean | Whether the librarian runs automatically |
| library.librarianMinPending | 40 | integer | The minimum number of pending items before the librarian runs |
| library.librarianMinGapMin | 15 | integer | The minimum gap in minutes before the librarian runs |


## VMs

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| vm.cpuShare | 0.2 | number | The CPU share for each VM (0 to 1) |
| vm.memoryMB | 4096 | integer | The memory allocation for each VM in MB |
| vm.maxTotalShare | 0.6 | number | The maximum total CPU share across all VMs (0 to 1) |
| vm.ramReserveMB | 6144 | integer | The amount of RAM to reserve for VMs in MB |
| vm.maxHostCpuLoad | 85 | integer | The maximum CPU load on the host before throttling |
| vm.vmRoot | C:/lc-vms | path | The root directory for VMs |
| vm.baseVhdx | C:/lc-vms/base/win-base.vhdx | path | The base VHDX file for VMs |
| vm.checkpoint | clean | string | The checkpointing mode for VMs |
| vm.credFile | secrets/vm-cred.xml | path | The file containing VM credentials |
| vm.execTimeoutSec | 600 | integer | The timeout in seconds for VM execution |
| vm.maxOutputChars | 20000 | integer | The maximum number of characters for VM output |
| vm.leaseTtlMin | 240 | integer | The lease time-to-live in minutes |
| vm.guestDir | C:/lc | path | The guest directory path inside the VM |
| vm.maxToolCalls | 60 | integer | The maximum number of tool calls allowed in VMs |
| vm.secureBoot | false | boolean | Whether secure boot is enabled for VMs |
| vm.count | 3 | integer | The maximum number of VMs to create |
| vmPool.enabled | true | boolean | Browser cards with vm: pool are served by lc-managed pool VMs that open and close on demand |
| vmPool.max | 0 | integer | Most pool VMs at once; 0 = the broker maxVms |
| vmPool.openAfterSec | 60 | integer | A pool browser ticket waiting this long (all pool VMs busy, LLM slots free) opens another pool VM |
| vmPool.idleStopMin | 5 | integer | A pool VM idle this long is stopped |
| vmPool.minUpMin | 10 | integer | Never close a pool VM within this long of opening it (hysteresis) |
| vmPool.destroyAfterMin | 240 | integer | A pool VM stopped this long (or with a stale prep hash) is destroyed |


## Browser testing

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| browser.maxToolCalls | 120 | integer | The maximum number of tool calls allowed in browser testing |
| browser.maxOutputChars | 6000 | integer | The maximum number of characters in browser testing output |
| browser.actionTimeoutMs | 15000 | integer | The timeout in milliseconds for browser actions |
| browser.viewport | 1280x720 | string | The viewport size for browser testing |


## Red team

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| redteam.redactForClaude | true | boolean | Whether to redact content for Claude |
| redteam.maxLineChars | 200 | integer | The maximum number of characters per line for redaction |
| lockdown.extraPrograms | [] | list | Additional programs allowed in lockdown mode |


## Power & idle

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| gui.autoOpen | true | boolean | `lc start` and `lc run` open the dashboard in your browser once when they start the model server (never in CI, tests or VMs; LC_NO_GUI=1 also blocks). Same as --no-gui per run |
| power.serviceHours | 08:00-23:00 | string | Daily hours in this PC's local time. The drain period closes admission before the end. Use HH:MM-HH:MM or leave empty for all day |
| power.drainMinutes | 10 | integer | Minutes before the end of service hours to stop accepting new work and let admitted work finish |
| power.dailyActiveMinutes | 0 | integer | Shared across concurrent LC work on this PC. New work waits after the budget is reached. Zero means unlimited |
| power.enabled | true | boolean | Whether power management is enabled |
| power.serverIdleMin | 30 | integer | The minimum idle time in minutes before the server powers down |
| power.sleepWhenIdle | true | boolean | Whether to put the system to sleep when idle |
| power.sleepIdleMin | 30 | integer | The Windows idle watcher requires at least 30 minutes of inactivity before sleep |
| power.keepAwakeWhileWorking | true | boolean | Whether to keep the system awake while work is in progress |
| power.cpuBusyPct | 25 | integer | The CPU busy percentage threshold for power management |
| power.gpuBusyPct | 15 | integer | The GPU busy percentage threshold for power management |
| power.tickSec | 60 | integer | The tick interval in seconds for power management |
| power.ignoreShellPattern | mcp|npx|uvx | string | The shell pattern to ignore for power management |
| power.recycleAboveGB | auto (fallback: max(4, round(RAM_GB*0.58))) | integer | The amount of VRAM above which to recycle (auto or value in GB). Formula: `max(4, round(RAM_GB*0.58))` |
| power.recycleIdleMin | 3 | integer | The minimum idle time in minutes before recycling VRAM |
| power.recycleGrowthGB | auto (fallback: max(2, round(RAM_GB*0.1))) | integer | The growth threshold in GB before recycling VRAM. Formula: `max(2, round(RAM_GB*0.1))` |
| power.recycleAtWaveEnd | true | boolean | Whether to recycle VRAM at the end of each wave |


## Advanced

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
| downloads.llamaCppRepo | ggml-org/llama.cpp | path | The GitHub repository for llama.cpp |
| downloads.llamaCppTag | b12198 | string | The tag to use for llama.cpp |
| apiKeyFile | secrets/api-key.txt | path | The file path for the API key |
| autoRepair | 1 | boolean | Whether to enable automatic repair |
| gui.port | 47821 | integer | Fixed local port (127.0.0.1) so the dashboard is reused instead of started twice. 0 picks a free port each time |
| improve.enabled | true | boolean | Whether to enable AI-powered improvements |
| improve.autoApply | true | boolean | Whether improvements are auto-applied |
| improve.minNewChats | 3 | integer | Minimum new chats before improvement |
| improve.minIntervalHours | 24 | integer | Minimum hours between improvements |
| improve.maxCheckerCallsPerRun | 4 | integer | Maximum checker calls per improvement run |
| improve.maxRefinerCalls | 3 | integer | Maximum refiner calls per improvement |
| improve.maxJudgeProposals | 6 | integer | Maximum judge proposals per improvement |
| improve.maxDiffLines | 40 | integer | Maximum diff lines to process |
| improve.coreMaxBytes | 5120 | integer | Maximum bytes for core operations |
| improve.analystModel | null | string | The model used for analysis |
| improve.timeoutSec | 300 | integer | Timeout for improvement operations |
| improve.measureMinChats | 2 | integer | Minimum chats to measure improvement |
| improve.humanOnly | ["setup/**","vm/**","config/profiles/**","bin/agentcli.mjs","bin/improve*.mjs","bin/power.mjs","bin/redteam.mjs","bin/lockdown*","skill/redteam/SCOPE.md","test/improve*.mjs","install.ps1","setup.ps1","**/*lockdown*","**/*secret*"] | list | File globs that require human approval; the self-improver may never change these |
| improve.distill.enabled | true | boolean | Allow skill distillation / new-skill runs |
| improve.distill.minFailRate | 0.3 | number | Category first-pass failure rate that triggers distillation |
| improve.distill.minLessons | 5 | integer | Lessons+suggestions per category within the window that trigger distillation |
| improve.distill.minTasks | 5 | integer | Minimum tasks in a category before its failure rate counts |
| improve.distill.windowDays | 30 | integer | Days to look back for distillation analysis |
| improve.distill.maxRunsPerDay | 1 | integer | Maximum automatic distillation runs per day. Further runs wait for the next daily budget |
| improve.distill.tokenBudget | 60000 | integer | Estimated cloud tokens per distill run |
| improve.distill.maxIterations | 3 | integer | Maximum iterations for distillation |
| improve.distill.notLocalBelow | 0.25 | number | Held-out pass rate below which a category is marked notLocal |
| improve.distill.noopAbove | 0.9 | number | Baseline held-out pass rate above which nothing is done |
| improve.distill.maxDiffLines | 150 | integer | Changed-line cap for a distilled skill rewrite (replaces maxDiffLines for distill only) |
| improve.distill.benchDir | tools/bench | string | Benchmark directory for distillation |
| improve.distill.skills | {} | list | Map of category to skill file relative to repo (e.g. {"testing":"skill/local-coder/ref/TESTING.md"}) |
| sections.auto | true | boolean | Whether sections are created automatically |
| sections.maxFileLines | 1500 | integer | The maximum number of lines in a file before it's split |
| sections.minOversized | 3 | integer | The minimum number of oversized sections before splitting |
| sections.maxSectionLines | 300 | integer | The maximum number of lines in a section |
| sections.hugeSectionLines | 1000 | integer | The number of lines at which a section is considered huge |
| sections.chunkLines | 2000 | integer | The number of lines in each chunk |
| sections.targetMin | 80 | integer | The minimum target number of lines per section |
| sections.targetMax | 220 | integer | The maximum target number of lines per section |
| compact.enabled | true | boolean | Whether compact mode is enabled |
| compact.thresholdTokens | 14000 | integer | The token threshold for triggering compaction |
| compact.keepTurns | 4 | integer | The number of turns to keep during compaction |
| compact.minToolChars | 1500 | integer | The minimum number of characters in a tool call to keep |
| compact.minReasoningChars | 700 | integer | The minimum number of characters in reasoning to keep |
| compact.maxSections | 12 | integer | The maximum number of sections to keep |
| compact.concurrency | 4 | integer | The concurrency level for compaction |
| compact.maxCompactions | 3 | integer | The maximum number of compaction operations |


## Other keys

| key | default | type/options | what it does |
|-----|---------|--------------|-------------|
