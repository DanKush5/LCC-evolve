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
    let dead = false, timer = null, next = 0, mode = (ctx.initialMode === 'sweep') ? 'sweep' : 'quick';

    container.textContent = '';
    const quickRadio = el('input', { type: 'radio', name: 'mode', value: 'quick', id: 'mode-quick', checked: mode === 'quick' });
    const sweepRadio = el('input', { type: 'radio', name: 'mode', value: 'sweep', id: 'mode-sweep', checked: mode === 'sweep' });
    const minutesInput = el('input', { type: 'number', id: 'calib-minutes', min: 5, max: 60, value: 20, disabled: mode === 'quick' });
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
    container.appendChild(el('div', { class: 'radio' }, quickRadio, el('label', { for: 'mode-quick' }, 'Quick estimate (seconds, from hardware formulas)')));
    container.appendChild(el('div', { class: 'radio' }, sweepRadio, el('label', { for: 'mode-sweep' }, 'Full sweep (10-20 min, tries real server settings)')));
    container.appendChild(el('div', {}, el('label', { for: 'calib-minutes' }, 'Minutes (sweep): '), minutesInput));
    container.appendChild(el('div', {}, startBtn, ' ', stopBtn));
    for (const n of [statusEl, bestEl, etaEl, msgEl, table, resultEl]) container.appendChild(n);

    function setRunning(running) { startBtn.disabled = running; stopBtn.disabled = !running; quickRadio.disabled = sweepRadio.disabled = running; }

    function addRow(ev) {
      const c = ev.candidate;
      tbody.appendChild(el('tr', { class: ev.best ? 'trial-best' : 'trial-row' },
        el('td', {}, ev.phase || ''), el('td', {}, ev.axis || ''),
        el('td', {}, ev.trial !== undefined ? ev.trial + '/' + (ev.of ?? '?') : ''),
        el('td', {}, c && typeof c === 'object' ? JSON.stringify(c) : (c ?? '')),
        el('td', {}, typeof ev.score === 'number' ? ev.score.toFixed(4) : '')));
    }

    function showResult(res) {
      resultEl.textContent = '';
      if (!res) { resultEl.textContent = 'No results yet'; return; }
      const ul = el('ul');
      for (const [k, v] of Object.entries(res.values || {})) ul.appendChild(el('li', {}, k + ': ' + JSON.stringify(v)));
      resultEl.appendChild(ul);
      resultEl.appendChild(el('div', {}, 'Score: ' + res.score));
      resultEl.appendChild(el('div', {}, 'Saved to your settings - restart the server to apply'));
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
      if (r.state === 'running') { setRunning(true); timer = setTimeout(poll, 1500); return; }
      timer = null; setRunning(false);
      etaEl.textContent = '';
      if (r.state === 'unavailable') { startBtn.disabled = true; startBtn.title = 'Calibration is not installed in this copy'; }
      if (r.state === 'done') { showResult(r.result); msgEl.textContent = 'Calibration complete'; if (reloadConfig) reloadConfig().catch(() => {}); }
      if (r.state === 'error') msgEl.textContent = r.error || 'Calibration failed';
    }

    startBtn.addEventListener('click', async () => {
      const minutes = parseInt(minutesInput.value, 10) || 20;
      tbody.textContent = ''; next = 0; showResult(null); msgEl.textContent = '';
      try { await api('POST', '/api/calibrate', { mode, minutes }); }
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
