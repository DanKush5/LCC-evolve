// CSS classes used: heading, radio, button-start, button-stop, status, best-so-far, eta, message, trial-table, trial-row, trial-best, result-section
// Classic script, loaded before app.js; defines window.LCCalib = { mount(container, ctx), renderHardware(container, hw, refreshFn) }.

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

  // GET /api/calibrate?since=N -> {state,mode,events:[{phase,axis,trial,of,candidate,score,best,etaSec,msg}],next,best,result,error}
  // POST /api/calibrate {mode,minutes} -> starts; api() throws Error with .status 409 (running) / 503 (unavailable)
  // POST /api/calibrate/abort -> aborts
  function mount(container, ctx) {
    const { api, reloadConfig } = ctx;
    let dead = false, timer = null, doneShown = false, next = 0, mode = (ctx.initialMode === 'sweep') ? 'sweep' : 'quick';

    container.textContent = '';
    const quickRadio = el('input', { type: 'radio', name: 'mode', value: 'quick', id: 'mode-quick', checked: mode === 'quick' });
    const sweepRadio = el('input', { type: 'radio', name: 'mode', value: 'sweep', id: 'mode-sweep', checked: mode === 'sweep' });
    const minutesInput = el('input', { type: 'number', id: 'calib-minutes', min: 5, max: 60, value: 20, disabled: mode === 'quick' });
    const undo=el('button',{class:'button',hidden:true,onclick:async()=>{
      try {await api('POST','/api/calibrate/undo');await reloadConfig();await poll();} catch(e){msgEl.textContent=e.message;}
    }},'Undo calibration');
    const charts=el('div',{class:'history-grid'});
    const measureBox = el('input', { type: 'checkbox', id: 'calib-measure', checked: true });
    const measureEl = el('div', { class: 'message', id: 'calib-measure-status', role: 'status', 'aria-live': 'polite' });
    const startBtn = el('button', { class: 'button button-start', id: 'btn-start' }, 'Start');
    const stopBtn = el('button', { class: 'button button-stop', id: 'btn-stop', disabled: true }, 'Stop');
    const statusEl = el('div', { class: 'status', role: 'status', 'aria-live': 'polite' }, 'Idle');
    const bestEl = el('div', { class: 'best-so-far' }, 'Best: none');
    const etaEl = el('div', { class: 'eta' });
    const msgEl = el('div', { class: 'message' });
    const tbody = el('tbody');
    const table = el('table', { class: 'trial-table' }, el('caption', {}, 'Calibration trials'), tbody);
    const resultEl = el('div', { class: 'result-section' }, 'No results yet');

    quickRadio.addEventListener('change', () => { mode = 'quick'; minutesInput.disabled = true; });
    sweepRadio.addEventListener('change', () => { mode = 'sweep'; minutesInput.disabled = false; });

    container.appendChild(el('h2', { class: 'heading' }, 'Calibration'));
    const keys=Object.entries(ctx.getConfig().schema.keys).filter(([,v])=>v.tunable).map(([,v])=>v.label);
    container.appendChild(el('details',{},el('summary',{},'Settings calibration can tune'),el('p',{},keys.join(', '))));
    container.appendChild(el('div', { class: 'radio' }, quickRadio, el('label', { for: 'mode-quick' }, 'Quick estimate (seconds, from hardware formulas)')));
    container.appendChild(el('div', { class: 'radio' }, sweepRadio, el('label', { for: 'mode-sweep' }, 'Full sweep (20–40 min, measures real throughput under load)')));
    container.appendChild(el('div', {}, el('label', { for: 'calib-minutes' }, 'Minutes (sweep): '), minutesInput));
    container.appendChild(el('div', {}, measureBox, el('label', { for: 'calib-measure' }, ' Then measure the model capability (high / medium / low; takes a while)')));
    container.appendChild(el('div', {}, startBtn, ' ', stopBtn, ' ', undo));
    for (const n of [statusEl, etaEl, msgEl, measureEl, charts, table, resultEl]) container.appendChild(n);

    // GET /api/calibrate -> measure: null | { state: running|done|error|skipped|aborted, msg, steps, capability, measured, error }
    function showMeasure(m) {
      if (!m) { measureEl.textContent = ''; return false; }
      const hard = m.measured && m.measured.hard !== null && m.measured.hard !== undefined ? ' (hard suite ' + Math.round(m.measured.hard * 100) + '%' + (m.measured.demoted ? ', demoted to medium' : '') + ')' : '';
      measureEl.textContent = m.state === 'running' ? 'Capability test: ' + (m.msg || 'running ...')
        : m.state === 'done' ? 'Capability: ' + String(m.capability).toUpperCase() + hard
        : m.state === 'aborted' ? 'Capability test stopped (calibration is kept)'
        : m.state === 'skipped' ? 'Capability test skipped'
        : 'Capability test failed: ' + (m.error || 'unknown') + ' (calibration is kept)';
      return m.state === 'running';
    }

    function setRunning(running) { startBtn.disabled = running; stopBtn.disabled = !running; quickRadio.disabled = sweepRadio.disabled = running; }

    function addRow(ev) {
      const c = ev.candidate;
      tbody.appendChild(el('tr', { class: ev.best ? 'trial-best' : 'trial-row' },
        el('td', {}, ev.phase || ''), el('td', {}, ev.axis || ''),
        el('td', {}, ev.trial !== undefined ? (typeof ev.trial === 'object' ? tbody.children.length + 1 : ev.trial) + '/' + (ev.of ?? '?') : ''),
        el('td', {}, c && typeof c === 'object' ? JSON.stringify(c) : (c ?? '')),
        el('td', {}, typeof ev.score === 'number' ? ev.score.toFixed(4) : '')));
    }

    function showResult(res) {
      resultEl.textContent = '';
      if (!res) { resultEl.textContent = 'No results yet'; return; }
      resultEl.append(el('h3',{},res.mode==='quick'?'Hardware estimate':'Measured capacity'));
      if(res.table?.length)resultEl.append(el('table',{class:'trial-table'},el('thead',{},el('tr',{},['Setting','Before','Calibrated'].map(t=>el('th',{},t)))),
        el('tbody',{},res.table.map(r=>el('tr',{},el('td',{},r.key),el('td',{},String(r.old ?? '—')),el('td',{},String(r.new)))))));
      if (res.throughputBySlots?.length) resultEl.append(el('table',{class:'trial-table'},
        el('caption',{},'Aggregate generation throughput'),el('thead',{},el('tr',{},el('th',{},'Concurrent requests'),el('th',{},'Tokens per second'))),
        el('tbody',{},res.throughputBySlots.map(r=>el('tr',{},el('td',{},r.level),el('td',{},r.score.toFixed(1)))))));
      if(res.bench)resultEl.append(el('p',{},'Prefill '+Math.round(res.bench.promptTps)+' tok/s · generation '+Math.round(res.bench.genTps)+' tok/s'));
      const headroom=res.estimates?.headroomMB ?? res.estimates?.vramSplit?.headroomMB;
      if(Number.isFinite(headroom)) resultEl.append(el('p',{},'Estimated VRAM headroom · '+Math.round(headroom)+' MB'));
      resultEl.append(el('p',{},'Restart the model server to apply the saved settings.'));

    }

    async function poll() {
      if (dead) return;
      let r;
      try { r = await api('GET', '/api/calibrate?since=' + next); }
      catch (e) { msgEl.textContent = 'Poll error: ' + e.message; timer = null; return; }
      if (dead) return;
      for (const ev of r.events || []) {
        addRow(ev);
        if (ev.msg) msgEl.textContent = ev.msg;
        if (typeof ev.etaSec === 'number') etaEl.textContent = 'about ' + Math.max(1, Math.round(ev.etaSec / 60)) + ' min left';
      }
      if (typeof r.next === 'number') next = r.next;
      if (r.best) bestEl.textContent = 'Best: ' + JSON.stringify(r.best);
      statusEl.textContent = r.state === 'unavailable' ? 'Calibration is not installed in this copy' : r.state;
      undo.hidden=!r.canUndo || r.state==='running';
      if(r.samples?.length) {
        const end=Date.now(),pointData={start:Math.min(end-60000,r.samples[0].at),end,step:5000,points:r.samples};
        charts.replaceChildren(...[['vramGiB','VRAM',' GiB'],['ramGiB','RAM',' GiB'],['cpuPct','CPU','%'],['tempC','GPU temperature',' °C']].map(s=>window.LCHistory.chart(el,pointData,...s)));
      }
      if (r.state === 'idle') showResult(r.result);
      const measuring = showMeasure(r.measure);
      if (r.state === 'running') { setRunning(true); timer = setTimeout(poll, 1500); return; }
      if (measuring) { // calibration finished: show its result now, keep polling the capability test
        if (r.state === 'done' && !doneShown) { doneShown = true; showResult(r.result); msgEl.textContent = 'Calibration complete'; if (reloadConfig) reloadConfig().catch(() => {}); }
        setRunning(true); stopBtn.disabled = false; timer = setTimeout(poll, 3000); return;
      }
      timer = null; setRunning(false);
      etaEl.textContent = '';
      if (r.state === 'unavailable') { startBtn.disabled = true; startBtn.title = 'Calibration is not installed in this copy'; }
      if (r.state === 'done') { showResult(r.result); msgEl.textContent = 'Calibration complete'; if (reloadConfig) reloadConfig().catch(() => {}); }
      if (['error','aborted'].includes(r.state)) msgEl.textContent = r.error || 'Calibration failed';
    }

    startBtn.addEventListener('click', async () => {
      const minutes = parseInt(minutesInput.value, 10) || 20;
      tbody.textContent = ''; next = 0; doneShown = false; showResult(null); msgEl.textContent = ''; measureEl.textContent = '';
      try {
        if(mode==='sweep') {
          if(!confirm('Run a high-load calibration for up to '+minutes+' minutes? This will use nearly all available GPU, RAM and CPU.'))return;
          const server=await api('GET','/api/server');
          if(server.up) {
            if(!confirm('Stop the local model server and interrupt its requests before calibration?'))return;
            const r=await api('POST','/api/server/stop');if(!r.ok)throw Error(r.output || 'Server stop failed');
          }
        }
        await api('POST', '/api/calibrate', { mode, minutes, consent:mode==='sweep', measure: measureBox.checked });
      }
      catch (e) {
        if (e.status === 503) { statusEl.textContent = 'Calibration is not installed in this copy'; startBtn.disabled = true; return; }
        if (e.status !== 409) { msgEl.textContent = e.message; return; }
      }
      setRunning(true);
      if (!timer) poll();
    });
    stopBtn.addEventListener('click', async () => {
      try { await api('POST', '/api/calibrate/abort', {}); msgEl.textContent = 'Aborting...'; } catch (e) { msgEl.textContent = e.message; }
    });

    poll();
    return { unmount() { dead = true; if (timer) clearTimeout(timer); timer = null; } };
  }

  function renderHardware(container, hw, refreshFn) {
    if (!hw) {
      container.textContent = '';
      const card = el('div', { class: 'card' }, 'No hardware information yet - click Refresh');
      container.appendChild(card);
      return;
    }
    
    const hwData = typeof hw === 'object' && hw.hw !== undefined ? hw.hw : hw;
    
    const card = el('div', { class: 'card' });
    const heading = el('h3', { class: 'heading' }, 'Hardware');
    card.appendChild(heading);
    
    const rows = [];
    
    if (hwData.gpu) {
      const gpu = hwData.gpu;
      const vramGb = (gpu.vramMB || 0) / 1024;
      rows.push(el('div', {}, `GPU: ${gpu.name || 'Unknown'} (${vramGb.toFixed(1)} GB VRAM)`));
      if (gpu.freeMB) {
        rows.push(el('div', {}, `Free VRAM: ${(gpu.freeMB / 1024).toFixed(1)} GB`));
      }
      if (gpu.driver) {
        rows.push(el('div', {}, `Driver: ${gpu.driver}`));
      }
    }
    
    if(Number.isFinite(hwData.ramMB)) rows.push(el('div',{},'RAM · '+(hwData.ramMB/1024).toFixed(1)+' GiB total, '+(hwData.freeRamMB/1024).toFixed(1)+' GiB available'));
    if (hwData.memory) {
      const mem = hwData.memory;
      rows.push(el('div', {}, `RAM: ${mem.totalGB} GB total, ${mem.freeGB} GB free`));
    }
    
    if (hwData.cpu) {
      const cpu = hwData.cpu;
      rows.push(el('div', {}, `CPU: ${cpu.name || 'Unknown'} (${cpu.cores} cores, ${cpu.threads} threads)`));
    }
    
    if (hwData.os) {
      rows.push(el('div', {}, `OS: ${hwData.os}`));
    }
    
    const cardContent = el('div');
    for (const row of rows) {
      cardContent.appendChild(row);
    }
    
    card.appendChild(cardContent);
    container.appendChild(card);
  }

  window.LCCalib = { mount, renderHardware };

})();
