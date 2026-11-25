# Calibration spec (shared by all calib tasks; not shipped)

Repo: this repository (ES modules, node >= 20, no dependencies, `node:test` for tests, run as `node --test test/<file>`).
Config API (bin/config.mjs, do NOT edit): `HOME, paths(home) {user, hwCache, defaults...}, readUser(home), writeUser(user, home),
resolveConfig({home, user, hw}) -> cfg (cfg.server.{exe,model,port,host,ctx,parallel,threads,ngl,flashAttn,batch,ubatch,kvUnified,
cacheTypeK,cacheTypeV,cacheRamMB,extraArgs,modelId}, cfg.limits.{maxVramPct,maxVramMB,maxRamPct,reserveRamMB,maxCpuPct,maxThreads},
cfg.vm.{count,memoryMB}, cfg.locked[] (dotted keys like "server.parallel"), cfg.apiKeyFile), buildServerArgs(server) -> flag list
(-ngl -fa --prio -b -ub --kv-unified --cache-type-k/v --cache-ram ... ; it does NOT include -m, --host, --port, -c, -np, -t, --api-key-file),
hwFingerprint(hw), getKey(obj,'a.b'), setKey(obj,'a.b',v)`.
Existing lc starts the server as: `exe -m <model> --host H --port P -c <ctx> -np <parallel> --threads <threads> --api-key-file <file> ...buildServerArgs(server)`.
ctx is the TOTAL context shared by all slots when kvUnified is true (hand-tuned reference: ctx 196608, parallel 12).

## hwprobe.mjs
`probeHardware({ refresh=false, home=HOME, exec })` -> `{ gpu:{vendor:'nvidia',name,vramMB,freeMB,driver,powerLimitW}|null, ramMB, freeRamMB, cpu:{name,cores,threads}, os, probedAt }`.
`exec(cmd, args) -> stdout string` is injectable (default: child_process.execFileSync with 5 s timeout, errors -> null). Cache file `paths(home).hwCache`
(state/hw.json), valid 1 h unless refresh. nvidia-smi query: `--query-gpu=name,memory.total,memory.free,driver_version,power.limit --format=csv,noheader,nounits`
(one line per GPU; pick the largest memory.total; "[N/A]" fields -> null). CPU name/physical cores via
`powershell -NoProfile -Command "Get-CimInstance Win32_Processor | Select Name,NumberOfCores,NumberOfLogicalProcessors | ConvertTo-Json"` on win32, else os.cpus() with cores = threads/2.
`readGgufMeta(file)` -> `{ arch, layers, attnLayers, kvHeads, headDim, ctxLen, fileBytes } ` (null fields when unknown; never throws, returns null for non-GGUF).
Reads the header only with positional fs.readSync (skip arrays by walking their elements; never read the tensor data). GGUF v2/v3 little endian: magic "GGUF", u32 version,
u64 tensorCount, u64 kvCount, then per kv: string key (u64 len + bytes), u32 valueType, value. Value types: 0 u8,1 i8,2 u16,3 i16,4 u32,5 i32,6 f32,7 bool,8 string,9 array (u32 elemType, u64 count, elements),10 u64,11 i64,12 f64.
Keys: `general.architecture`; `<arch>.block_count` (layers); `<arch>.attention.head_count_kv` (number or array of per-layer numbers: use the max non-zero);
`<arch>.attention.head_count`; `<arch>.embedding_length`; `<arch>.attention.key_length` (headDim; else embedding_length/head_count);
`<arch>.context_length`; hybrid models: `<arch>.full_attention_interval` n -> attnLayers = ceil(layers/n); otherwise attnLayers = layers.
`kvBytesPerToken(meta, cacheTypeK, cacheTypeV)` -> number|null = attnLayers * kvHeads * headDim * (bytesK + bytesV); bytes per element: f16 2, q8_0 34/32, q4_0 18/32, q4_1 20/32, q5_0 22/32, q5_1 24/32, f32 4. null when meta fields missing.

## benchload.mjs
`runBenchload({ baseUrl, apiKey, concurrency, ctxPerSlot, maxMs=55000, maxTokens=256, signal, home=HOME })` ->
`{ ok, requests, completed, errors, kvFail, promptTokens, cachedTokens, genTokens, wallMs, promptTps, genTps, usefulTps, errorSamples:[...] }`.
Workload: deterministic, built only from this repo's own files (bin/*.mjs and prompts/*.md under `home`, sorted by name, fixed slices; no randomness; seed field 1).
`concurrency` simultaneous requests to POST `{baseUrl}/v1/chat/completions` (Authorization Bearer apiKey if given), each: shared system prefix (same text for all, ~1500 tokens) +
a per-task user message (a code slice + "Summarise this module, then write a patch that adds input validation"), size scaled so prompt tokens ~ min(0.45*ctxPerSlot, 6000) (estimate 3.5 chars/token);
every 3rd task reuses the previous task's whole prompt (cache reuse); `max_tokens: maxTokens`, `temperature 0.6`, `seed 1`, `stream:false`, `chat_template_kwargs:{enable_thinking:true}`, `reasoning_budget_tokens` not sent.
Run 2 rounds of `concurrency` requests (stop starting new work after maxMs). Use response `timings` (prompt_n, prompt_ms, predicted_n, predicted_ms, cache_n) when present, else usage.
An HTTP error or body text containing "context size" / "exceeds the available context" counts as error, and kvFail++ for the latter. `usefulTps = (promptTokens*0.25 + genTokens) / (wallMs/1000)` (prompt tokens are cheap; weight 0.25).

## calibrate.mjs
Tunable keys (dotted, as in user.calibration.values): server.ctx, server.parallel, server.ubatch, server.batch, server.cacheTypeK, server.cacheTypeV, server.kvUnified, server.flashAttn,
server.threads, server.ngl, server.cacheRamMB, coordination.maxActiveTasks, power.recycleAboveGB, power.recycleGrowthGB. Locked keys (cfg.locked, and any key the user set in user.json overrides is NOT locked: only cfg.locked) keep their effective value from resolveConfig and are never changed.

`quickValues({ hw, meta, cfg })` (pure, exported) -> `{ values: {server:{...}, coordination:{...}, power:{...}}, flat: {'server.ctx':..}, estimates:{ vramMB, kvMBPerToken, ramMB }, notes:[...] }`:
- GPU: vramCap = min(hw.gpu.vramMB*maxVramPct/100, maxVramMB ?? Infinity). overheadMB = 700 + 0.35*ubatch (CUDA ctx + compute buffer). modelMB = meta.fileBytes/2^20.
  kvBudgetMB = vramCap - modelMB - overheadMB (min 0). kvPerTok = kvBytesPerToken(meta,K,V) (fallback 100 KB/token when null).
  ctxTotal = floor(kvBudgetMB*2^20/kvPerTok / 4096)*4096, capped at 16 slots * 32768 and at least 8192. parallel = clamp(floor(ctxTotal/16384), 1, 16) (target >= 16k tokens per slot);
  when ctxTotal/parallel > 65536 (very plentiful VRAM) raise parallel (up to 16) so each slot has ~32768+. If locked, use the locked value and derive the rest from it.
  ubatch 2048 when vramCap >= 10000 MB else 1024 when >= 6000 else 512; batch = max(2048, ubatch). Keep cacheTypeK/V, kvUnified, flashAttn at their cfg values.
- Memory-fit rule: estimates.vramMB = modelMB + overheadMB + ctxTotal*kvPerTok/2^20 must be <= vramCap (reduce ctx/parallel until it is, else notes a warning).
- RAM: ramBudgetMB = hw.ramMB*maxRamPct/100 - reserveRamMB - (cfg.vm.count>0 ? cfg.vm.count*cfg.vm.memoryMB : 0) - (modelMB if ngl==0); cacheRamMB = clamp(floor(ramBudgetMB*0.6/1024)*1024, 0, 24576)... use 0 when the budget is < 2048.
  power.recycleAboveGB = max(4, round(ramGB*0.58)), power.recycleGrowthGB = max(2, round(ramGB*0.1)). coordination.maxActiveTasks = max(1, min(8, round(parallel*2/3))).
- CPU: threads = max(1, min(hw.cpu.cores, maxThreads ?? Infinity, floor(hw.cpu.threads*maxCpuPct/100))).
- CPU-only (hw.gpu null): ngl 0, flashAttn "auto", parallel = clamp(floor(freeRAM-based ctx / 16384),1,4) with ctxTotal = parallel*16384, ubatch 512, batch 2048 and no VRAM rule (RAM must hold model + KV within the RAM budget).
- Then locked keys are overwritten by cfg's effective value.
Reference check: RTX 5070 12 GB, 64 GB RAM, 6 cores, qwen3.5-9b (hybrid attn, small KV) should give ctx ~196k, parallel 8-12, ubatch 2048, cacheRamMB ~24576, threads 6.

`estimateVramMB(candidate, hw, meta)` exported, same formulas as above for an arbitrary candidate flat map.

Sweep engine `sweepCalibration({ start, locked, limits, estimate, runTrial, budgetMs, signal, onProgress, log })` (exported, pure orchestration, `runTrial(candidateFlat) -> {score, ok, reason, vramMB, ramMB, bench}` injected):
coordinate descent over unlocked axes in this order with candidate values: parallel (current, x0.5, x1.5, x2, clamp 1..16) -> ctx (x0.5,x0.75,x1.25,x1.5, multiples of 4096, >= 16384*parallel/2) ->
ubatch (512,1024,2048,4096; batch = max(batch, ubatch)) -> cacheTypeK/cacheTypeV (q8_0, f16, q4_0) -> kvUnified (true,false) -> flashAttn (on,off) -> threads (cores-1, cores, min(cores+? ,logical)).
Per axis: try candidates nearest-first away from the current value in both directions; skip candidates whose `estimate(candidate)` exceeds the caps (reported as skipped, not a trial); stop the axis after 2 consecutive non-improving trials;
a candidate replaces best only if score > best*1.02. Time budget: axis budget = remaining/remainingAxes; stop everything when time is out or signal aborted (keep best, mode "sweep-partial"). Returns `{ best (flat map), bestScore, trials:[{axis,candidate,score,ok,reason,ms}], mode:'sweep'|'sweep-partial'|'sweep-failed', startScore }`.
Hard rejection (score 0): load failure, vramMB > cap, ramMB > cap; score = bench.usefulTps * (1 - min(0.9, errors/requests)) and * 0.1 when kvFail > 0.

Real trial `realTrial(flat, ctx)`: spawn `cfg.server.exe [...exeArgs] -m model --host 127.0.0.1 --port <port default 8099> -c ctx -np parallel --threads t --api-key-file ... + buildServerArgs(server with candidate)`; poll `/health` until 200 (max startTimeoutSec, abort if process exits: reason = last stderr line);
VRAM via nvidia-smi memory.used after load (minus baseline used before); RAM = process working set via `tasklist`/ps (best effort); runBenchload with concurrency = parallel; then kill the process tree and wait for exit (taskkill /T /F on win32). Always clean up in finally.
Pre-flight for sweep: if cfg port (8088) answers /health or the sweep port is busy -> refuse with: "A model server is already running on port 8088 (and holds GPU memory). Run `lc stop`, then `lc calibrate` again, or use `lc calibrate --quick`."; also refuse when hw free VRAM < 60% of the model size + overhead.

`runCalibration({ mode:'quick'|'sweep', minutes=20, port=8099, dryRun, signal, onProgress, home, hw, exec, exeArgs })` -> `{ values, score, trials, mode, table }`; writes `user.calibration = { at: iso, mode, model: modelId, hw: hwFingerprint(hw), score, values, locked }` via readUser/writeUser keeping all other user.json keys; skip the write when dryRun. Trial log -> `state/calibration/<iso>.jsonl` (one JSON line per trial). `table` = array of {key, old, new, deltaPct}.
`main(argv)`: flags `--quick`, `--minutes N`, `--port N`, `--dry-run`, `--json`, `--help`; prints the old-vs-new table (and nothing else but a one-line summary) in text mode; returns exit code 0/1; Ctrl+C -> AbortController, partial result is kept and written.
`onProgress(ev)`: `{ phase, axis, trial, of, candidate, score, best, etaSec, msg }`.

## Test helper (test/helpers/mock-llama.mjs)
`startMockLlama({ port=0, maxCtxTotal=Infinity, slots=4, latency })` -> `{ url, port, close(), stats }`: node http server; GET /health -> 200 {"status":"ok"}; POST /v1/chat/completions -> JSON with
`choices[0].message.content`, `usage`, and llama.cpp-style `timings {prompt_n, prompt_ms, predicted_n, predicted_ms, cache_n}`; simulated speed is a deterministic function so tests have a known optimum (option `speed(params)` default: peak at parallel 8, ubatch 2048);
when the request's prompt tokens (chars/3.5) exceed the per-slot context (maxCtxTotal/slots) it answers HTTP 400 with body error message "request (N tokens) exceeds the available context size". Also CLI: `node test/helpers/mock-llama.mjs --port N -c C -np P -ub U ...` (ignores unknown flags; used as a fake llama-server via exeArgs), and honours env LC_MOCK_FAIL_ABOVE_CTX (exit 1 with stderr line "failed to allocate" when -c above it at startup).

## maxActiveTasks (architect addition)
coordination.maxActiveTasks = number of concurrent lc tickets (chat requests) that maximised aggregate throughput without context overflows. Quick: round(parallel*2/3) capped 1..8 (hand tuning: 8 with parallel 12). Sweep: after the axes, measure benchload concurrency levels (e.g. 2,4,6,8,10,12 <= parallel) with the best config and pick the smallest level reaching >= 95% of the best usefulTps. Skip when locked. After writing, print it in the table together with derived leads/tasksPerWave (call resolveConfig again and read its `orchestration` block when present; omit the line if absent).

## KV pool sizing and compaction (architect addition 2)
- KV pool floor = maxActiveTasks x p95TaskContext x 1.2 + headroom (p95TaskContext: benchload reports per-request context `ctxTokensP95` = prompt+gen tokens p95; quick mode assumes 24000). ctx never goes below this floor (unless VRAM cannot hold it: then note a warning). Above the floor, spare VRAM (within maxVramPct) is NOT automatically given to ctx: quick mode keeps ctx at the floor rounded up to 4096 plus 15% (capped by the VRAM budget) and lists the leftover as headroom; the sweep spends spare VRAM on whatever raises measured throughput (larger ubatch/compute buffer, more slots, larger pool).
  The reference machine must still produce ctx >= ~196k when maxActiveTasks=8 and p95 24000 (8*24000*1.2 = 230k is clipped by the VRAM budget: use min(floor, VRAM-fit ctx)).
- The result includes `vramSplit: { modelMB, kvMB, computeMB, headroomMB, capMB }` (printed in the table output and stored in the result, not in user.json values).
- compact.thresholdTokens: write it ONLY as a cap: min(current effective cfg.compact.thresholdTokens, floor(ctx / maxActiveTasks * 0.5)); never raise it; omit the key when the cap is not lower than the current value; skip when "compact.thresholdTokens" is locked.
- Tests must cover both a 12 GB/64 GB and a 24 GB/32 GB profile for floor, vramSplit and the compact cap.

## Module split (final)
readGgufMeta and kvBytesPerToken live in bin/gguf.mjs (tested by test/gguf.test.mjs with a synthetic GGUF buffer written to a temp file); bin/hwprobe.mjs imports and re-exports them plus has probeHardware and parseNvidiaCsv.

## Parallel cap (decision)
Quick-mode parallel = clamp(floor(ctxTotal/16384), 1, 12). Only when ctxTotal/12 > 65536 (very plentiful VRAM) it may rise up to 16 so slots keep ~32768+. (Reference machine: ctx ~225k -> parallel 12.)
