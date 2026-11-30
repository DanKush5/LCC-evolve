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

let data = null, models = null, view = null, errors = {}, calibHandle = null, fleetHandle = null;
let sensorTimer, activityHandle = null, query = '', result = '', restartNeeded = false;
const pinChanges = new Map();
const invalidText = new Map();
const settingLabel = k => data.schema.keys[k]?.label || k;
const applyLabel = {'now':'Next request','next-task':'Next command or task','next-agent':'Next agent','server-restart':'Restart server','reinstall':'Next setup','calibration':'Next calibration','next-launch':'Next launch'};
function dirtyKeys() { return new Set([...Object.keys(pending.set), ...pending.unset, ...pinChanges.keys(), ...Object.keys(errors)]); }
function pin(key,value) {
  if ((data.locked || []).includes(key) === value) pinChanges.delete(key); else pinChanges.set(key,value);
}
function discard() { pending = {set:{},unset:new Set()}; pinChanges.clear(); invalidText.clear(); errors = {}; }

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

function pendingCount() { return dirtyKeys().size; }

function currentValue(key) {
  if (key in pending.set) return pending.set[key];
  if(data.sources[key]==='auto-fallback' && !pending.unset.has(key))return 'auto';
  if (pending.unset.has(key)) return data.defaults[key];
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
  if (text === '' && def === null) return null;
  if (t === 'int' || t === 'number') {
    const n = Number(text);
    if (String(text).trim() === '' || !Number.isFinite(n)) throw new Error('not a number');
    if (t === 'int' && !Number.isInteger(n)) throw new Error('must be a whole number');
    if (schema.min != null && n < schema.min) throw new Error('Minimum is ' + schema.min);
    if (schema.max != null && n > schema.max) throw new Error('Maximum is ' + schema.max);
    return n;
  }
  if (t === 'list') return String(text).split(/\r?\n|,/).map(s => s.trim()).filter(Boolean).map((s,i) => {
    if (schema.itemType !== 'number') return s;
    const n = Number(s);
    if (!Number.isFinite(n) || n < schema.itemMin || n > schema.itemMax) throw new Error('Item ' + (i+1) + ' must be a number from 0 to 2');
    return n;
  });
  if (t === 'map') { try { const v = JSON.parse(text || '{}'); if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error(); return v; } catch (e) { throw new Error('Enter a JSON object'); } }
  return String(text);
}

function setPending(key, value) {
  pending.unset.delete(key);
  if (JSON.stringify(value) === JSON.stringify(data.effective[key])) delete pending.set[key];
  else {
    pending.set[key] = value;
    if (data.schema.keys[key]?.tunable) pin(key,true);
  }
  invalidText.delete(key);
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

  const describeModel = () => {
    const m = models?.models.find(m => m.id === model.value);
    return m ? [m.sizeGB && m.sizeGB + ' GB download', m.minVramGB && m.minVramGB + ' GB VRAM', m.description].filter(Boolean).join(' · ') : '';
  };
  const description = el('small', {class:'model-help'}, describeModel());
  model.addEventListener('change', () => description.textContent = describeModel());
  const up = !!data.serverUp;
  const serverBtn = el('button', { class: 'button ' + (up ? 'button-stop' : 'button-start'), onclick: async () => {
    if (up && !confirm('Stop this model server? Active model requests will be interrupted.')) return;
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
    data.localModel && el('label', {}, 'Model ', model, description),
    data.localModel && el('span', { class:'server-chip' }, up ? '● Running ' : '○ Stopped ', serverBtn),
    data.localModel && el('span', { class:'calib-badge' }, 'Calibration · ' + (data.calibrationStatus === 'none' ? 'never' : data.calibrationStatus)),
    el('button', {class:'button',onclick:() => {view='Setup';render();}}, 'Setup'),
    el('label',{}, 'Theme ',el('select',{'aria-label':'Theme',onchange:e=>{
      document.documentElement.dataset.theme=e.target.value;localStorage.setItem('lc-theme',e.target.value);
    }},['system','light','dark'].map(t=>el('option',{value:t,selected:t===(document.documentElement.dataset.theme || 'system')},t)))));
  return header;
}

function renderNav() {
  const mk = name => el('button', { class: 'nav-btn', 'aria-current': view === name ? 'page' : null,
    onclick: () => { view = name; render(); } }, name);
  const nav = el('nav', { 'aria-label': 'Settings groups' });
  nav.append(el('small', {}, 'Dashboard'), mk('Activity'), mk('Hardware'), el('small', {}, 'Settings'));
  const search = el('input', {type:'search',placeholder:'Find a setting',value:query,'aria-label':'Find a setting',oninput:e=>{
    query=e.target.value; view='Search'; document.querySelector('main')?.replaceWith(renderMain());
  }});
  nav.append(search);
  for (const g of data.schema.groups) {
    if (g === 'Calibration' || !data.localModel && ['Local model','GPU & server','Limits'].includes(g)) continue;
    const n = [...dirtyKeys()].filter(k=>data.schema.keys[k]?.group === g).length;
    const button = mk(g); button.dataset.group = g; if (n) button.textContent += ' (' + n + ')';
    nav.append(button);
  }
  nav.append(el('small', {}, 'Tools'), mk('Fleet'));
  if (data.localModel) nav.append(mk('Calibration'));
  return nav;
}

function makeInput(key, schema) {
  const val = currentValue(key);
  const id = 'f__' + key.replace(/\./g, '__');
  const common = { id, 'data-key': key, class: 'field-input', placeholder:toText(schema.example,schema.type) };
  if (key==='server.model' && models?.models.length) {
    const select=el('select',{...common,onchange:e=>{setPending(key,e.target.value);render();}},
      models.models.map(m=>el('option',{value:m.id},m.label + (m.present?'':' · not downloaded'))));
    select.value=val;return select;
  }
  if (schema.readOnly) return el('output',{id},toText(val,schema.type));
  const onChange = (get) => (e) => {
    try { setPending(key, fromText(get(e.target), schema, key)); e.target.classList.add('changed'); }
    catch (err) { errors[key] = err.message; invalidText.set(key,e.target.value); }
    const holder = e.target.closest('.field-row');
    const m = holder && holder.querySelector('.error-inline');
    if (m) m.textContent = errors[key] || '';
    holder?.classList.toggle('dirty', dirtyKeys().has(key));
    const tune = holder?.querySelector('.pin-toggle input');
    if (tune) tune.checked = !(pinChanges.get(key) ?? data.locked.includes(key));
    refreshSaveBar();
  };
  if (schema.type === 'bool') {
    return el('input', { ...common, type: 'checkbox', checked: !!val, onchange: onChange(t => t.checked) });
  }
  if (schema.type === 'enum') {
    const s = el('select', { ...common, onchange: onChange(t => t.value) },
      (schema.options || []).map(o => el('option', { value: String(o) }, schema.optionLabels?.[o] || String(o))));
    s.value = String(val);
    return s;
  }
  if (schema.type === 'list' || schema.type === 'map') {
    return el('textarea', { ...common, rows: 3, oninput: onChange(t => t.value) }, invalidText.get(key) ?? toText(val, schema.type));
  }
  const numeric = (schema.type === 'int' || schema.type === 'number') && data.defaults[key] !== 'auto';
  return el('input', { ...common, type: numeric ? 'number' : 'text',
    min: numeric ? schema.min : null, max: numeric ? schema.max : null,
    step: numeric ? (schema.step || (schema.type === 'int' ? 1 : 'any')) : null,
    value: invalidText.get(key) ?? toText(val, schema.type), oninput: onChange(t => t.value) });
}

function renderRow(key, schema) {
  const changed = dirtyKeys().has(key), src = data.sources[key] || 'default';
  const input = makeInput(key,schema);
  const details = el('details', {class:'field-more'},el('summary',{},'Details'),
    el('div',{},'Default · ' + JSON.stringify(data.defaults[key]) + (schema.unit ? ' ' + schema.unit : '')),
    el('div',{},'Setting · ' + key),schema.effect && el('div',{},schema.effect),
    schema.options && el('div',{},'Options · ' + schema.options.join(', ')),
    (schema.min != null || schema.max != null) && el('div',{},'Range · ' + (schema.min ?? 'unbounded') + ' to ' + (schema.max ?? 'unbounded')),
    !schema.readOnly && el('button',{class:'reset-btn',onclick:()=>{setPending(key,schema.example);render();}},'Use example'));
  const left = el('div', {class:'field-info'}, el('label', {class:'field-label',for:input.id},schema.label || key),
    el('small',{class:'field-help'},schema.help),el('small',{class:'apply-badge'},applyLabel[schema.appliesTo]),details);
  const right = el('div',{class:'field-control'},input,
    schema.type === 'map' && el('small',{},'Format · JSON object'), schema.type === 'list' && el('small',{},'Format · comma-separated or one per line'),
    el('div',{},schema.unit && el('small',{},schema.unit + ' '),
      el('span',{class:'value-source','data-source':src,title:'Effective value supplied by ' + src},src),
      data.defaults[key] === 'auto' && el('small',{},' · effective ' + data.effective[key])));
  if (schema.tunable) right.append(el('label',{class:'pin-toggle'},
    el('input',{type:'checkbox',checked:!(pinChanges.get(key) ?? data.locked.includes(key)),onchange:e=>{
      pin(key,!e.target.checked);
      if(e.target.checked && (data.sources[key] === 'user' || key in pending.set)) {delete pending.set[key];pending.unset.add(key);}
      render();
    }}),' Let calibration tune this'));
  if (src === 'user' || changed) right.append(el('button',{class:'reset-btn',title:'Shipped default: ' + JSON.stringify(data.defaults[key]),onclick:()=>{
    delete pending.set[key];pending.unset.add(key);if(schema.tunable)pin(key,false);delete errors[key];invalidText.delete(key);render();
  }},'Reset to default (' + toText(data.defaults[key],schema.type).slice(0,32) + ')'));
  const row = el('div',{class:'field-row' + (changed ? ' dirty' : ''),'data-key-row':key},left,right,
    el('div',{class:'error-inline',role:'alert'},errors[key] || ''));
  return row;
}

function stopCalib() { if (calibHandle) { try { calibHandle.unmount(); } catch (e) { /* ignore */ } calibHandle = null; } }

function stopFleet() { if (fleetHandle) { try { fleetHandle.unmount(); } catch (e) { /* ignore */ } fleetHandle = null; } }

function renderMain() {
  clearInterval(sensorTimer);
  if (activityHandle) { activityHandle.unmount(); activityHandle = null; }
  stopCalib();
  stopFleet();
  const main = el('main', { role: 'main' });
  const ctx = { api, getConfig: () => data, reloadConfig: async () => { data = await api('GET', '/api/config'); } };
  if (view === 'Setup') {
    window.LCSetup.mount(main,{el,api,data,models,finish:async dest=>{data=await api('GET','/api/config');view=dest;render();}});
    return main;
  }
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
  const card = el('section',{class:'settings-card'},el('h2',{},view === 'Search' ? 'Search settings' : view));
  const advanced = el('details',{},el('summary',{},'Advanced settings'));
  if (['Local model','GPU & server','Limits'].includes(view)) card.append(el('p',{},'Editing a tunable value pins it. Enable calibration on that row to let it tune the value again.'));
  for (const [key, schema] of Object.entries(data.schema.keys)) {
    if (['profile','locked'].includes(key) || !data.localModel && /^(server|limits)\./.test(key)) continue;
    if (view === 'Search' ? ![key,schema.label,schema.help].join(' ').toLowerCase().includes(query.toLowerCase()) : schema.group !== view) continue;
    (schema.advanced && view !== 'Search' ? advanced : card).append(renderRow(key,schema));
  }
  if (advanced.children.length > 1) card.append(advanced);
  if (view === 'Search' && card.children.length === 1) card.append(el('p',{},'No matching settings.'));
  main.append(card);
  const budget=card.querySelector('[data-key-row="limits.maxVramPct"] .field-info');
  if (budget) {
    const live=el('small',{class:'field-help'});budget.append(live);
    const read=async()=>{try {
      const activity=await api('GET','/api/activity'), used=activity.averages?.vramGiB?.mean, total=data.hw?.gpu?.vramMB;
      live.textContent=Number.isFinite(used)?'VRAM used · '+used.toFixed(1)+' GiB'+(total?' · largest adapter '+(total/1024).toFixed(1)+' GiB':'')+' (5 min average)':'VRAM telemetry unavailable';
    }catch{live.textContent='VRAM telemetry unavailable';}};
    read();sensorTimer=setInterval(()=>{if(!document.hidden)read();},15000);
  }
  return main;
}

function refreshSaveBar() {
  for (const btn of document.querySelectorAll('[data-group]')) {
    const g = btn.dataset.group, count = [...dirtyKeys()].filter(k=>data.schema.keys[k]?.group === g).length;
    btn.textContent = g + (count ? ' (' + count + ')' : '');
  }
  const old = document.getElementById('save-bar');
  const bar = renderSaveBar();
  if (old) old.remove();
  const app = document.getElementById('app');
  if (bar && app) app.insertBefore(bar, document.getElementById('status'));
}

function renderSaveBar() {
  const n = pendingCount();
  if (!n && !Object.keys(errors).length) return null;
  return el('div', { class: 'save-bar', id: 'save-bar' },
    el('span', {}, n + (n === 1 ? ' unsaved change' : ' unsaved changes')),
    el('button', { class: 'save-btn', disabled:Object.keys(errors).length > 0, onclick: save }, 'Save'),
    el('button', { class: 'discard-btn', onclick: () => { discard(); render(); } }, 'Discard'));
}

async function save() {
  const changed = [...dirtyKeys()];
  const locks = new Set(data.locked);
  for (const [k,v] of pinChanges) { if(v) locks.add(k); else locks.delete(k); }
  const payload = { ...(pinChanges.size ? {locked:[...locks]} : {}), set: { ...pending.set }, unset: Array.from(pending.unset) };
  if ('profile' in payload.set) { payload.profile = payload.set.profile; delete payload.set.profile; }
  try {
    data = await api('PUT', '/api/user', payload);
    discard();
    const groups = new Map();
    for (const key of changed) {
      const applies = applyLabel[data.schema.keys[key]?.appliesTo] || 'Next command';
      groups.set(applies,[...(groups.get(applies)||[]),settingLabel(key)]);
    }
    result = 'Saved ' + changed.length + ' setting' + (changed.length === 1 ? '' : 's') + '. ' + [...groups].map(([a,ks])=>a+' · '+ks.join(', ')).join('. ');
    restartNeeded = groups.has('Restart server');
    render();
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
  const feedback = result && el('div',{class:'save-result',role:'status'},result, restartNeeded && data.serverUp && el('button',{class:'button',onclick:async()=>{
    if(!confirm('Restart the model server and interrupt active requests?')) return;
    try { const r=await api('POST','/api/server/restart'); result=r.ok?'Server restarted':r.output; restartNeeded=!r.ok; render(); } catch(e){showStatus(e.message);}
  }},'Restart server now'));
  const problems = Object.keys(errors);
  const summary = problems.length && el('div',{class:'errors-summary'},problems.length+' settings need attention ',problems.map(k=>el('button',{onclick:()=>{
    query=k;view='Search';render();document.getElementById('f__'+k.replace(/\./g,'__'))?.focus();
  }},settingLabel(k))));
  const parts = [renderHeader(), feedback, summary, body, renderSaveBar(),
    el('div', { id: 'status', class: 'status-line', role: 'status', 'aria-live': 'assertive' })];
  app.textContent = '';
  for (const p of parts) if (p) app.appendChild(p);
}

async function boot() {
  const app = document.getElementById('app');
  document.documentElement.dataset.theme=localStorage.getItem('lc-theme') || 'system';
  try { data = await api('GET', '/api/config'); }
  catch (e) { app.textContent = 'Failed to load config: ' + e.message; return; }
  try { models = await api('GET', '/api/models'); } catch (e) { models = null; }
  view = data.firstRun ? 'Setup' : 'Activity';
  render();
}

// Orchestrator only: when a fleet worker's model server starts, show the Activity page (its history row).
const workerUp = new Map();
setInterval(async () => {
  if (!data || document.hidden || !data.user?.fleet?.enabled || view === 'Setup') return;
  try {
    const act = await api('GET', '/api/activity');
    let started = false;
    for (const m of act.machines || []) {
      const up = m.samples?.serverUp === true;
      if (workerUp.get(m.name) === false && up) started = true;
      workerUp.set(m.name, up);
    }
    if (started && view !== 'Activity') { view = 'Activity'; render(); }
  } catch { /* offline: try again next tick */ }
}, 5000);

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

})();
