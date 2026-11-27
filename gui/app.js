(function() {
'use strict';
// lc settings page. Classic script (calib.js loads first and defines window.LCCalib).

const token = new URLSearchParams(location.search).get('t') || '';

// Every request (GET too) carries the token; error responses throw Error with .status and .errors.
async function api(method, path, body) {
  const init = { method, headers: { 'x-lc-token': token } };
  if (method !== 'GET') { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body || {}); }
  const r = await fetch(path, init);
  let j = null;
  try { j = await r.json(); } catch (e) { /* non-JSON body */ }
  if (!r.ok) {
    const err = new Error((j && j.error) || (r.status === 401 ? 'unauthorized' : r.status === 403 ? 'forbidden' : 'HTTP ' + r.status));
    err.status = r.status;
    err.errors = (j && j.errors) || [];
    throw err;
  }
  return j;
}

let data = null, models = null, view = null, showAdvanced = false, errors = {}, calibHandle = null, fleetHandle = null;
let activityHandle = null;
let pending = { set: {}, unset: new Set() };

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const ch of children.flat()) {
    if (ch === null || ch === undefined || ch === false) continue;
    node.appendChild(ch instanceof Node ? ch : document.createTextNode(String(ch)));
  }
  return node;
}

function showStatus(msg) { const s = document.getElementById('status'); if (s) s.textContent = msg; }

function pendingCount() { return Object.keys(pending.set).length + pending.unset.size; }

function currentValue(key) {
  if (key in pending.set) return pending.set[key];
  return data.effective[key];
}

function toText(v, type) {
  if (v === null || v === undefined) return '';
  if (type === 'map') return JSON.stringify(v, null, 1);
  if (type === 'list') return Array.isArray(v) ? v.join('\n') : String(v);
  return String(v);
}

// Convert edited text back to the typed value; throws on bad input
function fromText(text, schema, key) {
  const t = schema.type;
  if (t === 'bool') return text === true || text === 'true';
  const def = data.defaults[key];
  if (def === 'auto' && String(text).trim().toLowerCase() === 'auto') return 'auto';
  if (t === 'int' || t === 'number') {
    const n = Number(text);
    if (String(text).trim() === '' || !Number.isFinite(n)) throw new Error('not a number');
    if (t === 'int' && !Number.isInteger(n)) throw new Error('must be a whole number');
    return n;
  }
  if (t === 'list') return String(text).split(/\r?\n|,/).map(s => s.trim()).filter(Boolean);
  if (t === 'map') { try { return JSON.parse(text || '{}'); } catch (e) { throw new Error('invalid JSON'); } }
  return String(text);
}

function setPending(key, value) {
  pending.unset.delete(key);
  if (JSON.stringify(value) === JSON.stringify(data.effective[key])) delete pending.set[key];
  else pending.set[key] = value;
  delete errors[key];
  refreshSaveBar();
}

function renderHeader() {
  const profile = el('select', { id: 'profile', class: 'profile-select', 'aria-label': 'Profile',
    onchange: e => { setPending('profile', e.target.value); } },
    (data.profiles || []).map(p => el('option', { value: p.name }, p.label || p.name)));
  profile.value = currentValue('profile') || '';

  const modelOpts = ((models && models.models) || []).map(m =>
    el('option', { value: m.id }, m.label + (m.present ? '' : ' (not downloaded)') + (m.fit === 'no' ? ' [too big]' : '')));
  const model = el('select', { id: 'model', class: 'model-select', 'aria-label': 'Model', style: 'max-width:100%',
    onchange: e => { setPending('server.model', e.target.value); } }, modelOpts);
  const curModel = currentValue('server.model') || (models && models.current);
  if (curModel) model.value = curModel;

  const up = !!data.serverUp;
  const serverBtn = el('button', { class: 'button ' + (up ? 'button-stop' : 'button-start'), onclick: async () => {
    serverBtn.disabled = true;
    showStatus((up ? 'Stopping' : 'Starting') + ' server...');
    try {
      const result = await api('POST', '/api/server/' + (up ? 'stop' : 'start'));
      data = await api('GET', '/api/config');
      render();
      showStatus(result.ok && data.serverUp !== up ? (up ? 'Server stopped' : 'Server started') : result.output || 'Server status did not change.');
    } catch (e) { serverBtn.disabled = false; showStatus('Server: ' + e.message); }
  } }, up ? 'Stop server' : 'Start server');

  const header = el('div', { class: 'header' },
    el('h1', {}, 'Local coder'),
    el('label', {}, 'Profile ', profile),
    el('label', {}, 'Model ', model),
    el('span', {}, 'Server: ', up ? 'running ' : 'stopped ', serverBtn),
    el('span', {}, 'Calibration: ', el('span', { class: 'calib-badge' }, data.calibrationStatus || 'none')));

  if (data.firstRun) {
    header.appendChild(el('div', { class: 'banner' }, 'Calibrate for this PC (10-20 min) - recommended before first use ',
      el('button', { class: 'button', onclick: () => { view = 'Calibration'; render(); } }, 'Calibrate')));
  }
  return header;
}

function renderNav() {
  const mk = name => el('button', { class: 'nav-btn', 'aria-current': view === name ? 'page' : null,
    onclick: () => { view = name; render(); } }, name);
  const nav = el('nav', { 'aria-label': 'Settings groups' });
  nav.appendChild(mk('Activity'));
  for (const g of data.schema.groups) {
    const keys = Object.values(data.schema.keys).filter(k => k.group === g);
    if (keys.some(k => !k.advanced || showAdvanced)) nav.appendChild(mk(g));
  }
  nav.appendChild(mk('Fleet'));
  nav.appendChild(mk('Calibration'));
  nav.appendChild(mk('Hardware'));
  nav.appendChild(el('label', { class: 'show-advanced' },
    el('input', { type: 'checkbox', class: 'show-advanced-checkbox', id: 'show-advanced', checked: showAdvanced,
      onchange: e => { showAdvanced = e.target.checked; render(); } }), ' Show advanced'));
  return nav;
}

function makeInput(key, schema) {
  const val = currentValue(key);
  const id = 'f__' + key.replace(/\./g, '__');
  const common = { id, 'data-key': key, class: 'field-input' };
  const onChange = (get) => (e) => {
    try { setPending(key, fromText(get(e.target), schema, key)); e.target.classList.add('changed'); }
    catch (err) { errors[key] = err.message; }
    const holder = e.target.closest('.field-row');
    const m = holder && holder.querySelector('.error-inline');
    if (m) m.textContent = errors[key] || '';
  };
  if (schema.type === 'bool') {
    return el('input', { ...common, type: 'checkbox', checked: !!val, onchange: onChange(t => t.checked) });
  }
  if (schema.type === 'enum') {
    const s = el('select', { ...common, onchange: onChange(t => t.value) },
      (schema.options || []).map(o => el('option', { value: String(o) }, String(o))));
    s.value = String(val);
    return s;
  }
  if (schema.type === 'list' || schema.type === 'map') {
    return el('textarea', { ...common, rows: 3, onchange: onChange(t => t.value) }, toText(val, schema.type));
  }
  const numeric = (schema.type === 'int' || schema.type === 'number') && data.defaults[key] !== 'auto';
  return el('input', { ...common, type: numeric ? 'number' : 'text',
    min: numeric ? schema.min : null, max: numeric ? schema.max : null,
    step: numeric ? (schema.step || (schema.type === 'int' ? 1 : 'any')) : null,
    value: toText(val, schema.type), onchange: onChange(t => t.value) });
}

function renderRow(key, schema) {
  const changed = key in pending.set || pending.unset.has(key);
  const src = data.sources[key] || 'default';
  const locked = (data.locked || []).includes(key);
  const row = el('div', { class: 'field-row', 'data-key-row': key });
  row.appendChild(el('label', { class: 'field-label', for: 'f__' + key.replace(/\./g, '__') }, schema.label || key));
  const input = makeInput(key, schema);
  if (changed) input.classList.add('changed');
  row.appendChild(input);
  if (schema.unit) row.appendChild(el('span', { class: 'field-unit' }, schema.unit));
  row.appendChild(el('span', { class: 'value-source', 'data-source': src }, src));
  if (schema.tunable) {
    row.appendChild(el('button', { class: 'lock-btn', 'aria-pressed': locked ? 'true' : 'false',
      title: locked ? 'Locked: calibration will not change this (click to unlock)' : 'Click to lock against calibration',
      onclick: async () => {
        try {
          const r = await api('POST', '/api/lock', { key, locked: !locked });
          data.locked = r.locked;
          render();
        } catch (e) { showStatus(e.message); }
      } }, locked ? '🔒' : '🔓'));
  } else {
    row.appendChild(el('button', { class: 'lock-btn', disabled: true, title: 'Calibration never changes this' }, '🔒'));
  }
  if (src === 'user' || key in pending.set) {
    row.appendChild(el('button', { class: 'reset-btn', onclick: () => {
      delete pending.set[key]; pending.unset.add(key); delete errors[key]; render();
    } }, 'Reset'));
  }
  if (schema.help) row.appendChild(el('small', { class: 'field-help' }, schema.help));
  row.appendChild(el('div', { class: 'error-inline', role: 'alert' }, errors[key] || ''));
  return row;
}

function stopCalib() { if (calibHandle) { try { calibHandle.unmount(); } catch (e) { /* ignore */ } calibHandle = null; } }

function stopFleet() { if (fleetHandle) { try { fleetHandle.unmount(); } catch (e) { /* ignore */ } fleetHandle = null; } }

function renderMain() {
  if (activityHandle) { activityHandle.unmount(); activityHandle = null; }
  stopCalib();
  stopFleet();
  const main = el('main', { role: 'main' });
  const ctx = { api, getConfig: () => data, reloadConfig: async () => { data = await api('GET', '/api/config'); } };
  if (view === 'Activity') {
    activityHandle = window.LCActivity.mount(main, { api, el, updateServer(up) {
      if (data.serverUp === up) return;
      data.serverUp = up;
      document.querySelector('.header')?.replaceWith(renderHeader());
    } });
    return main;
  }
  if (view === 'Fleet') {
    const box = el('div', { id: 'fleet-panel' });
    main.appendChild(box);
    if (!window.LCFleet) box.textContent = 'Panel not available'; else fleetHandle = window.LCFleet.mount(box, ctx);
    return main;
  }
  if (view === 'Calibration' || view === 'Hardware') {
    const box = el('div', { id: view === 'Calibration' ? 'calib-panel' : 'hw-panel' });
    main.appendChild(box);
    if (!window.LCCalib) { box.textContent = 'Panel not available'; return main; }
    if (view === 'Calibration') calibHandle = window.LCCalib.mount(box, ctx);
    else {
      const refresh = async () => {
        const r = await api('GET', '/api/hw?refresh=1');
        data.hw = r.hw || r; box.textContent = ''; window.LCCalib.renderHardware(box, data.hw, refresh);
      };
      window.LCCalib.renderHardware(box, data.hw, refresh);
      box.appendChild(el('button', { class: 'button', onclick: refresh }, 'Refresh hardware'));
    }
    return main;
  }
  for (const [key, schema] of Object.entries(data.schema.keys)) {
    if (schema.group !== view) continue;
    if (schema.advanced && !showAdvanced) continue;
    if (key === 'profile' || key === 'locked') continue;
    main.appendChild(renderRow(key, schema));
  }
  return main;
}

function refreshSaveBar() {
  const old = document.getElementById('save-bar');
  const bar = renderSaveBar();
  if (old) old.remove();
  const app = document.getElementById('app');
  if (bar && app) app.insertBefore(bar, document.getElementById('status'));
}

function renderSaveBar() {
  const n = pendingCount();
  if (!n) return null;
  return el('div', { class: 'save-bar', id: 'save-bar' },
    el('span', {}, n + (n === 1 ? ' unsaved change' : ' unsaved changes')),
    el('button', { class: 'save-btn', onclick: save }, 'Save'),
    el('button', { class: 'discard-btn', onclick: () => { pending = { set: {}, unset: new Set() }; errors = {}; render(); } }, 'Discard'));
}

async function save() {
  const payload = { set: { ...pending.set }, unset: Array.from(pending.unset) };
  if ('profile' in payload.set) { payload.profile = payload.set.profile; delete payload.set.profile; }
  try {
    data = await api('PUT', '/api/user', payload);
    pending = { set: {}, unset: new Set() }; errors = {};
    render();
    showStatus('Saved');
  } catch (e) {
    if (e.status === 400) {
      errors = {};
      for (const x of e.errors) errors[x.key] = x.msg;
      render();
      showStatus('Fix ' + (e.errors.length || 1) + ' setting(s): ' + e.message);
    } else showStatus('Save failed: ' + e.message);
  }
}

function render() {
  const app = document.getElementById('app');
  if (!app || !data) return;
  if (!view) view = 'Activity';
  const body = el('div', { class: 'nav' }, renderNav(), renderMain());
  const parts = [renderHeader(), body, renderSaveBar(),
    el('div', { id: 'status', class: 'status-line', role: 'status', 'aria-live': 'assertive' })];
  app.textContent = '';
  for (const p of parts) if (p) app.appendChild(p);
}

async function boot() {
  const app = document.getElementById('app');
  try { data = await api('GET', '/api/config'); }
  catch (e) { app.textContent = 'Failed to load config: ' + e.message; return; }
  try { models = await api('GET', '/api/models'); } catch (e) { models = null; }
  render();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

})();
