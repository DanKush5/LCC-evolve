# lc gui: API and schema contract

Server: `bin/gui.mjs` (`export async function main(argv)` -> exit code; also `export function createGuiServer({ home, token, onActivity })` returning an `http.Server` not yet listening, for tests). Page: `gui/index.html`, `gui/app.js`, `gui/style.css`.

## Auth and hosting
- Listens on 127.0.0.1, random port (`--port N` optional). Random token (crypto.randomBytes(16) hex). Prints `lc gui: http://127.0.0.1:<port>/?t=<token>`; opens default browser (`start "" <url>` via cmd on win32) unless `--no-open`.
- Every `/api/*` request needs header `x-lc-token: <token>` (or `?t=<token>`); else 401 `{error:"token required"}`. Requests whose Host header is not `127.0.0.1:<port>` or `localhost:<port>` get 403 (DNS rebinding).
- Static: `GET /` -> gui/index.html; `/app.js`, `/style.css` etc from gui/ only. Path traversal (`..`, encoded, backslash, absolute) -> 404. No directory listing. Only files directly inside gui/ (and subfolders) with extensions html js css svg png json. API.md is not served.
- The GUI stays in its foreground CLI process until interrupted. Closing the browser stops Activity polling. Reopen the printed local URL to reconnect.
- All JSON; errors `{error, errors?:[{key,msg}]}`.

## Schema (`config/schema.json`)
`{ "groups": [ordered group names], "keys": { "<dotted key>": { group, label, help, type, min?, max?, step?, options?, unit?, tunable?, advanced?, autoFallback? } } }`
type: int | number | bool | string | enum | path | list | map. A key whose default is `"auto"` also accepts the string "auto" (put `autoFallback` text). `agents.architect|lead|checker` are separate entries (null default = profile decides). `roles` and `server.env` are ONE entry each (type map, advanced). Meta keys `profile` (type enum, options = profile names) and `locked` (type list, advanced) are included.

## Activity

`GET /api/activity` returns a shared snapshot. A visible Activity tab requests it every 15 seconds. Concurrent viewers share each sample. Each observed PC samples CPU and RAM every five seconds. A single streaming NVIDIA counter process per sampler supplies GPU and VRAM at the same cadence, with a five-minute retry after a driver or command failure. The last five minutes of available observations are held in memory. CPU needs two consecutive samples. The dashboard process continues collecting once a minute when the browser is closed. A worker sampler with no local dashboard or telemetry requests expires after 90 seconds. Windows GPU engine counters provide utilization when NVIDIA telemetry is unavailable. Missing sensors have a null mean and a zero sample count.

| Fields | Coverage |
|---|---|
| `at, sampledSince, sampleCount, windowMs, averages` | This host, last five minutes of observations. CPU percentage, used RAM in GiB, busiest NVIDIA GPU percentage and total reported VRAM used in GiB. Each average gives its own count. |
| `running, queued, capacity, tickets, hold, availability, worker` | Coordinator counts and up to twelve ticket summaries. Worker mode also reports requests and CPU jobs served by this PC. Availability includes phase, daily usage and configured limit. |
| `machines` | Fleet summaries refreshed once per minute via each configured worker’s authenticated `GET /telemetry?dashboard=1`. Each response includes that PC’s own timestamp, rolling averages and per-sensor sample counts. Unreachable and older workers show a status. |
| `generation` | Total decode tok/s across all slots on this host (sum of each slot's latest `tg_3s` from the server log; falls back to the mean of up to five logged completions when the log has no slot timing lines) and the server log modification time. 0 when the log is untouched for 20 s. |
| `project, detailsAt, quality, projectRules, globalRules, reviews, alerts` | Refreshed at most once per minute. Up to 100 results from twelve observed wave directories under the launch project's .lc. Unchanged acceptance uses recorded v5 checker-group verdicts as its denominator. Rule counts include current entries, refined entries and total revisions. Suggestions reuse the existing reviewer. |

The browser requests no wake lock. Resource polling takes no worker slot or active minute and does not reset the watcher’s input-idle clock. A GUI started after a wave leaves the queue may never observe that wave. The outcome counts describe the visible sample.

### History and worker controls

- `GET /api/history?machine=local&range=hour` reads this host's saved observations. Use a worker name for fleet history and `hour`, `day`, or `week` for the range. Each point gives an epoch timestamp and the mean of the available readings for each metric. Missing metrics are omitted. The bucket widths are one, ten and sixty minutes respectively.
- History is stored in daily UTC files under `state/activity-history`. A stopped dashboard or unreachable worker leaves a gap.
- `POST /api/fleet/control` accepts a machine name and an action of `start`, `stop`, `resume`, `wake`, `power-off`, or `test`. Shutdown requires local worker permission and an idle worker. Wake respects machine policy and the service window.
- `POST /api/worker/off-day` pauses admission until explicitly resumed. `POST /api/worker/block` revokes manager access on this PC. `POST /api/worker/allow-join` permits a fresh invitation. Windows adapter configuration and firmware determine whether the physical machine wakes.
- Signed enrollment uses a dedicated pinned TLS listener on the manager, normally port 8091. The management GUI stays on loopback. Approval issues an individual worker credential. **Fleet → Revoke** removes it on the manager.

## Endpoints
- `GET /api/config` -> `{ effective: {dotted: value} (leaves of resolveConfig(), incl. profile), defaults: {dotted: value}, sources: {dotted: "default|model|profile|calibration|user|auto-fallback"}, locked: [keys], user: <raw user.json>, calibrationStatus, schema, hw (cached hardware or null), profiles: [{name,label}], firstRun: bool (true until setupDone has been saved), serverUp: bool, calibrateAvailable: bool }`
- `PUT /api/user` body `{ set?: {dotted: value}, unset?: [dotted], profile?: string, locked?: [keys] }` -> applies on top of the current user.json (setKey/delKey; set equal to default is removed instead), validates (config.mjs validateUser + schema type/min/max/options/"auto") and only then writes via writeUser. Invalid -> 400 `{error, errors:[{key,msg}]}` and nothing written. Success -> same payload as GET /api/config. The file only ever contains the diff.
- `POST /api/lock` body `{ key, locked: bool }` -> 400 if key unknown or its schema entry is not `tunable`; else updates user.locked (sorted, unique) -> `{ locked: [...] }`.
- `GET /api/models` -> `{ current: <modelId>, models: [{ id, label, file, sizeGB, minVramGB, present: bool (file exists in models/), fit: "yes"|"tight"|"no"|"unknown" }] }`; fit from cached hardware vramMB vs minVramGB (yes: vram >= minVramGB*1024; tight: >= 0.85 of it; no: below; unknown: no hw).
- `GET /api/hw?refresh=1` -> hardware object (probeHardware({refresh}) from ./hwprobe.mjs via dynamic import; fallback cachedHardware(); `{hw:null}` if none).
- `GET /api/calibrate?since=N` -> `{ state: "idle|running|done|error|unavailable", mode, startedAt, events: [onProgress events with index >= N], next: <next index>, best, result, error }`. `unavailable` when ./calibrate.mjs cannot be imported.
- `POST /api/calibrate` body `{ mode: "quick"|"sweep", minutes?: number }` -> starts `runCalibration({mode, minutes, signal, onProgress})` (dynamic import of ./calibrate.mjs) in-process; 409 if already running; 503 if unavailable. Events buffered (max 2000). Event shape: `{ phase, axis, trial, of, candidate, score, best, etaSec, msg }`. When finished state=done with `result` = `{values, score, trials, mode}`; failure -> state=error with message.
- `POST /api/calibrate/abort` -> aborts via AbortController; `{ok:true}`.
- `GET /api/server` -> `{ up: bool, url }` (fetch `http://<server.host>:<server.port>/health`, 1.5 s timeout). `POST /api/server/start` and `/api/server/stop` -> spawn `process.execPath bin/lc.mjs start|stop` (cwd = home, windowsHide, collect up to 4000 chars output, 120 s limit) -> `{ ok, output }`.

### Fleet (multi-PC; see docs/FLEET.md)
- `GET /api/fleet` -> `{ enabled, role: "orchestrator"|"worker"|"single", status: [{name, local, up, paused:{mode,reason,auto}|null, model:{disabled,loaded,starting,slots,busy,vision}|{unknown}|null, jobs:{enabled,running,max,cpu}|null, canWake, lastWake, error}], capacity, quietHours, worker: {configured,running,pid,name,host,port,paused,inflight,jobs,model,jobsEnabled}|null, keyFile }`. Probes machines (fleet.probe) only when fleet.enabled; the key contents are never returned.
- `POST /api/fleet/wake` body `{ name | "all" }` -> `{ sent: [names] }` (wakeAsleep manual); 400 when fleet is off or the machine has no MAC.
- `POST /api/fleet/key` -> `{ file, created }` (ensureKey; never the key).
- `POST /api/worker/{start|pause|stop|resume}` -> runs `lc worker <sub>` like the server endpoints -> `{ ok, output }`; any other sub -> 404.
- `PUT /api/user` additionally accepts `fleet` and `worker` (whole object replaces that section; `null` removes it) and `set`/`unset` of dotted `fleet.*`/`worker.*` keys. They are validated by `validateFleet`/`validateWorker` (machine name non-empty and unique, host non-empty, port 1-65535, MAC 12 hex digits with optional : or -, quietHours HH:MM-HH:MM, positive numbers, jobs.route auto|remote|local); errors are `{key:"fleet.machines[1].mac", msg}` and nothing is written. These keys have no schema.json entries (the Fleet panel owns them).

## Module split (internal interfaces, fixed)
- `bin/gui-lib.mjs` (config logic, sync, no http): `buildPayload(home)` -> the GET /api/config object WITHOUT serverUp/calibrateAvailable (those two are added by gui.mjs); `applyUserChanges(home, body)` -> `{ ok: true, user }` (validated candidate user, NOT yet written) or `{ ok: false, errors: [{key,msg}] }`; `lockChange(home, key, locked)` -> `{ ok:true, user }` or `{ ok:false, error }`; `modelsInfo(home)` -> the GET /api/models object; `readHw(home, refresh)` async -> hardware or null.
- `bin/gui-calib.mjs`: `createCalibrator(home)` -> `{ start({mode,minutes}) -> {status:200|409|503, body}, abort() -> {ok:true}, poll(since) -> the GET /api/calibrate body (async-safe, never throws), available() -> Promise<bool> }`.
- `bin/gui-fleet.mjs`: `validateFleet(f)`, `validateWorker(w)`, `validateFleetUser(user)`, `isFleetKey(k)`, `fleetInfo(home)` (async, GET /api/fleet), `wakeMachines(home, name)`, `makeKey(home)`, `workerAction(home, sub)`; reuses fleet.mjs/worker.mjs.
- `bin/gui.mjs` imports these, owns http/auth/static/routing/spawn/main, and writes user.json with config.mjs writeUser after applyUserChanges/lockChange succeed.
- Browser side: `gui/app.js` (state, fields, save, header/nav) and `gui/calib.js` (calibration + hardware panels). calib.js is a classic script loaded BEFORE app.js and defines `window.LCCalib = { mount(container, ctx) }` where ctx = `{ api(method, path, body), getConfig(), reloadConfig() }` (api returns parsed JSON or throws Error with .errors); mount renders the panel into `container` and returns `{ unmount() }` (stops polling). It also exports `window.LCCalib.renderHardware(container, hw, refreshFn)`.

- `gui/fleet.js` (classic script, loaded after calib.js, before app.js) defines `window.LCFleet = { mount(container, ctx) }` with the same ctx as LCCalib; it renders the Fleet nav page (role switch, orchestrator machines editor, worker controls), polls `/api/fleet` every 10 s only while mounted and returns `{ unmount() }`.
