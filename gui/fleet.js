// Classic script, loaded before app.js; defines window.LCFleet = { mount(container, ctx) }.
// ctx = { api(method, path, body), getConfig(), reloadConfig() }. mount returns { unmount() } (stops polling).
// Endpoints: GET /api/fleet, POST /api/fleet/wake|key, POST /api/worker/start|pause|stop|resume, PUT /api/user {fleet, worker}.
(function() {
  'use strict';

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (k === 'value' || k === 'checked' || k === 'disabled') node[k] = v;
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }
  const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const ROLE_HELP = {
    single: 'Single PC: everything runs on this PC. Fleet is off.',
    orchestrator: 'Orchestrator: this PC runs lc and sends model requests and npm/node jobs to other PCs (workers) as well.',
    worker: 'Worker: this PC lends its model and CPU to an orchestrator. Start the worker below.'
  };

  function mount(container, ctx) {
    const { api } = ctx;
    let dead = false, timer = null, info = null, msg = '', errs = {};
    const user = () => (ctx.getConfig() || {}).user || {};
    let role = 'single', fleet = {}, worker = null;

    function load() {
      const u = user();
      fleet = clone(u.fleet) || {};
      worker = u.worker ? clone(u.worker) : null;
      role = fleet.enabled ? 'orchestrator' : (worker ? 'worker' : 'single');
      if (!Array.isArray(fleet.machines)) fleet.machines = [];
    }

    function errFor(key) { return errs[key] ? el('div', { class: 'error-inline', role: 'alert' }, errs[key]) : null; }
    // generic input bound to obj[key]
    function field(label, obj, key, { type = 'text', num = false, placeholder = '', errKey, help } = {}) {
      const input = el('input', { class: 'field-input', type: num ? 'number' : type, value: obj[key] === undefined || obj[key] === null ? '' : obj[key], placeholder,
        onchange: e => {
          const t = e.target.value.trim();
          if (t === '' && key === 'serviceHours') obj[key] = ''; else if (t === '') delete obj[key]; else obj[key] = num ? Number(t) : t;
        } });
      return el('label', { class: 'fleet-field' }, el('span', { class: 'field-label' }, label), input, help && el('small', { class: 'field-help' }, help), errFor(errKey));
    }
    function check(label, get, set) {
      return el('label', { class: 'fleet-check' }, el('input', { type: 'checkbox', checked: !!get(), onchange: e => set(e.target.checked) }), ' ', label);
    }
    const section = (title, ...kids) => el('section', { class: 'card fleet-card' }, el('h3', {}, title), ...kids);

    function statusText(r) {
      if (!r.up) return 'DOWN' + (r.error ? ' (' + r.error + ')' : '');
      if (r.paused) return 'PAUSED (' + (r.paused.reason || r.paused.mode) + (r.paused.auto ? ', resumes by itself' : '') + ')';
      return 'up';
    }
    function modelText(r) {
      const m = r.model;
      if (!m) return 'no model';
      if (m.unknown) return 'model ?';
      if (m.disabled) return 'model off';
      return 'model ' + (m.loaded ? 'loaded' : m.starting ? 'starting' : 'starts on demand') + ', ' + (m.slots ?? '?') + ' slots' + (m.vision ? ', vision' : '') + (m.busy ? ', ' + m.busy + ' busy' : '');
    }
    function statusRows() {
      if (!info) return el('div', {}, 'Loading status...');
      if (!info.enabled) return el('div', { class: 'field-help' }, 'Fleet is off. Choose Orchestrator and Save to see the PCs here.');
      const rows = info.status.map(r => el('li', { class: 'fleet-row' },
        el('strong', {}, r.name), ' ' + statusText(r) + '; ' + modelText(r) +
        (r.jobs ? '; jobs ' + (r.jobs.enabled ? r.jobs.running + '/' + r.jobs.max : 'off') + (r.jobs.cpu ? ' (' + r.jobs.cpu + ')' : '') : '') +
        (r.calibrated ? ' · calibration '+r.calibrated : '') + (Number.isFinite(r.throughput) ? ' · '+Math.round(r.throughput)+' tok/s' : '') +
        (r.admissionReason ? ' · ' + r.admissionReason : '') +
        (Number.isFinite(r.availability?.usedMs) ? ' · ' + Math.floor(r.availability.usedMs / 60000) + ' active min today' : '') +
        (r.lastWake ? '; last wake ' + Math.round((Date.now() - r.lastWake) / 60000) + ' min ago' : '') + ' ',
        r.canWake && !r.up ? el('button', { class: 'button', onclick: () => act('/api/fleet/wake', { name: r.name }, 'Wake sent') }, 'Wake') : null));
      return el('div', {}, el('div', {}, 'Model capacity now: ' + info.capacity + ' task(s)' + (info.quietHours ? '; no automatic wake ' + info.quietHours : '')), el('ul', { class: 'fleet-list' }, rows));
    }
    function workerStatus() {
      const w = info && info.worker;
      if (!w) return el('div', { class: 'field-help' }, 'Save the worker role first, then start it here.');
      return el('div', { class: 'fleet-row' }, 'Worker "' + w.name + '": ' + (w.running ? 'running (pid ' + w.pid + ') on ' + w.host + ':' + w.port : 'NOT running') +
        '; ' + (w.paused ? 'PAUSED (' + w.paused.mode + (w.paused.reason ? ': ' + w.paused.reason : '') + ')' : 'sharing') + '; ' + w.inflight + ' model request(s), ' + w.jobs + ' job(s)');
    }

    async function refresh() {
      try { info = await api('GET', '/api/fleet'); } catch (e) { info = null; msg = 'Status failed: ' + e.message; }
      if (!dead) {
        updateStatus();
        try {await container.querySelector('section.enrollment')?.refresh?.();}catch(e){msg=e.message;updateStatus();}
      }
    }
    function updateStatus() {
      const a = container.querySelector('#fleet-status'), b = container.querySelector('#fleet-wstatus'), m = container.querySelector('#fleet-msg');
      if (a) { a.textContent = ''; a.appendChild(statusRows()); }
      if (b) { b.textContent = ''; b.appendChild(workerStatus()); }
      if (m) m.textContent = msg;
    }
    async function act(path, body, ok) {
      try { const r = await api('POST', path, body); msg = (r && r.sent && !r.sent.length) ? 'Nothing was woken.' : ok + (r && r.output ? ': ' + String(r.output).trim().slice(-300) : ''); }
      catch (e) { msg = e.message; }
      await refresh();
    }
    async function save() {
      errs = {};
      const f = clone(fleet), w = worker ? clone(worker) : null;
      f.enabled = role === 'orchestrator';
      const body = { fleet: Object.keys(f).length ? f : null, worker: role === 'worker' ? (w || {}) : null };
      if (role === 'worker' && !w) body.worker = {};
      try {
        await api('PUT', '/api/user', body);
        await ctx.reloadConfig();
        msg = 'Saved';
        load();
      } catch (e) {
        if (e.status === 400 && e.errors && e.errors.length) { for (const x of e.errors) errs[x.key] = x.msg; msg = 'Fix ' + e.errors.length + ' setting(s) marked below; nothing was saved.'; }
        else msg = 'Save failed: ' + e.message;
      }
      draw();
      await refresh();
    }

    function machineCard(m, i) {
      const p = 'fleet.machines[' + i + '].';
      const hasModel = m.model !== false, hasJobs = m.jobs !== false;
      const mdl = () => { if (!m.model || typeof m.model !== 'object') m.model = {}; return m.model; };
      const jb = () => { if (!m.jobs || typeof m.jobs !== 'object') m.jobs = {}; return m.jobs; };
      return el('div', { class: 'fleet-machine' },
        el('div', { class: 'fleet-grid' },
          field('Name', m, 'name', { errKey: p + 'name', placeholder: 'gpu-pc' }),
          field('Host / IP', m, 'host', { errKey: p + 'host', placeholder: '192.168.1.20', help:'Use the IPv4 address shown by ipconfig on the worker.' }),
          field('Port', m, 'port', { num: true, errKey: p + 'port', placeholder: '8090' }),
          field('MAC (for wake)', m, 'mac', { errKey: p + 'mac', placeholder: 'AA:BB:CC:DD:EE:FF', help:'Use the physical Ethernet address shown by getmac.' })),
        el('div', { class: 'fleet-grid' },
          check('Use its model', () => hasModel, v => { if (v) { if (m.model === false) delete m.model; } else m.model = false; draw(); }),
          hasModel ? field('Tasks', mdl(), 'tasks', { num: true, errKey: p + 'model.tasks' }) : null,
          hasModel ? field('Max task ctx', mdl(), 'maxTaskCtx', { num: true, errKey: p + 'model.maxTaskCtx' }) : null,
          hasModel ? check('Vision', () => mdl().vision, v => { if (v) mdl().vision = true; else delete mdl().vision; }) : null),
        el('div', { class: 'fleet-grid' },
          check('Run npm/node jobs there', () => hasJobs, v => { if (v) { if (m.jobs === false) delete m.jobs; } else m.jobs = false; draw(); }),
          hasJobs ? field('Job rank (higher = preferred)', jb(), 'rank', { num: true, errKey: p + 'jobs.rank' }) : null),
        el('div', { class: 'fleet-grid' },
          field('Wake and dispatch hours', m, 'serviceHours', { placeholder: m.serviceHours === '' ? 'All day' : '08:00-23:00', errKey: p + 'serviceHours', help: 'Orchestrator clock. Clear a saved range for all day.' }),
          field('Drain before cutoff (min)', m, 'drainMinutes', { num: true, placeholder: '10', errKey: p + 'drainMinutes' }),
          field('Daily active-minute budget', m, 'dailyActiveMinutes', { num: true, placeholder: '0', errKey: p + 'dailyActiveMinutes', help: '0 means unlimited. Uses active time reported by this worker.' })),
        el('button', {class:'button',onclick:()=>act('/api/fleet/control',{name:m.name,action:'test'},'Connected')},'Test connection'),
        m.enrollmentId && el('button',{class:'button',onclick:async()=>{
          if(!confirm('Revoke this worker and remove its credential?'))return;
          try {const r=await api('POST','/api/fleet/revoke',{name:m.name});msg=r.output;await ctx.reloadConfig();load();draw();await refresh();}catch(e){msg=e.message;updateStatus();}
        }},'Revoke enrollment'),
        el('button', { class: 'button', onclick: () => { fleet.machines.splice(i, 1); draw(); } }, 'Remove machine'));
    }

    function orchestratorPanel() {
      fleet.wake = fleet.wake || {}; fleet.jobs = fleet.jobs || {};
      const route = el('select', { class: 'field-input', onchange: e => { fleet.jobs.route = e.target.value; } },
        ...['auto', 'remote', 'local'].map(v => el('option', { value: v, selected: (fleet.jobs.route || 'auto') === v ? true : null }, v)));
      route.value = fleet.jobs.route || 'auto';
      return [
        window.LCEnroll.panel(el,api,'orchestrator',async()=>{await ctx.reloadConfig();load();draw();await refresh();}),
        section('Orchestrator',
          check('Use this PC\'s own model too', () => fleet.useLocal !== false, v => { fleet.useLocal = v; draw(); }),
          fleet.useLocal === false ? el('div', { class: 'banner' }, 'This PC has no model of its own here, so calibration must be run on each worker PC itself (lc calibrate there); the Calibration page only tunes the model on this PC.') : null,
          el('h4', {}, 'Machines'),
          fleet.machines.map(machineCard),
          errFor('fleet.machines'),
          el('button', { class: 'button', onclick: () => { fleet.machines.push({ name: '', host: '' }); draw(); } }, 'Add machine'),
          el('div', { class: 'fleet-grid' },
            field('Quiet hours (no automatic wake)', fleet.wake, 'quietHours', { errKey: 'fleet.wake.quietHours', placeholder: '23:00-07:00' }),
            el('label', { class: 'fleet-field' }, el('span', { class: 'field-label' }, 'Jobs route'), route, errFor('fleet.jobs.route')))),
        section('Fleet key',
          el('div', { class: 'field-help' }, 'Every PC needs the same key FILE. Create it here once, then copy the file (never paste its contents anywhere) to the same path on every worker PC.'),
          el('button', { class: 'button', onclick: async () => {
            try { const r = await api('POST', '/api/fleet/key', {}); msg = (r.created ? 'Created key file: ' : 'Key file already exists: ') + r.file + ' - copy this FILE to every PC.'; } catch (e) { msg = e.message; }
            draw();
          } }, 'Create fleet key')),
        section('Live status', el('div', { id: 'fleet-status' }, statusRows()))
      ];
    }

    function workerPanel() {
      worker = worker || {};
      worker.jobs = worker.jobs || {}; worker.autoPause = worker.autoPause || {};
      const btn = (label, sub, okMsg) => el('button', { class: 'button', onclick: () => act('/api/worker/' + sub, {}, okMsg) }, label);
      return [
        window.LCEnroll.panel(el,api,'worker',async()=>{await ctx.reloadConfig();load();draw();await refresh();}),
        section('Worker',
          el('div', { class: 'fleet-grid' },
            field('Name', worker, 'name', { errKey: 'worker.name', placeholder: '(host name)' }),
            field('Listen address', worker, 'host', { errKey: 'worker.host', placeholder: '0.0.0.0' }),
            field('Port', worker, 'port', { num: true, errKey: 'worker.port', placeholder: '8090' }),
            field('Max parallel jobs', worker.jobs, 'max', { num: true, errKey: 'worker.jobs.max', placeholder: '2' })),
          check('Allow remote PC shutdown', () => worker.allowPowerOff, v => worker.allowPowerOff=v),
          check('Allow Wake on LAN on enrollment', () => worker.allowWake, v => worker.allowWake=v),
          check('Pause automatically while a game uses the GPU', () => worker.autoPause.enabled, v => { worker.autoPause.enabled = v; }),
          errFor('worker.autoPause')),
        section('Worker control', el('div', { id: 'fleet-wstatus' }, workerStatus()),
          el('div', { class: 'fleet-grid' }, btn('Start', 'start', 'Start requested'), btn('Pause (finish current work)', 'pause', 'Paused'),
            btn('Stop now (free GPU)', 'stop', 'Stopped'), btn('Resume', 'resume', 'Resumed')))
      ];
    }

    function draw() {
      if (dead) return;
      container.textContent = '';
      const radio = (v, label) => el('label', { class: 'fleet-check' }, el('input', { type: 'radio', name: 'fleet-role', checked: role === v, onchange: () => { role = v; if (v === 'worker' && !worker) worker = {}; if(v==='orchestrator' && fleet.useLocal===undefined)fleet.useLocal=false; draw(); } }), ' ' + label);
      container.appendChild(el('div', { class: 'fleet-panel' },
        el('h2', {}, 'Fleet'),
        section('Role', radio('single', 'Single PC'), radio('orchestrator', 'Orchestrator'), radio('worker', 'Worker'), el('div', { class: 'field-help' }, ROLE_HELP[role])),
        role === 'orchestrator' ? orchestratorPanel() : null,
        role === 'worker' ? workerPanel() : null,
        el('div', { class: 'save-bar' }, el('button', { class: 'save-btn', onclick: save }, 'Save fleet settings'), el('span', { id: 'fleet-msg', role: 'status', 'aria-live': 'polite' }, msg))));
    }

    load();
    draw();
    refresh();
    timer = setInterval(() => { if (!dead && !document.hidden) refresh(); }, 10000);
    return { unmount() { dead = true; if (timer) clearInterval(timer); timer = null; } };
  }

  window.LCFleet = { mount };
})();
