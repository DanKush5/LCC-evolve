// Activity reads saved observations. Mounting this panel only issues GET requests.
(function () {
  'use strict';
  const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const fmt = (n, unit = '') => Number.isFinite(n) ? number.format(n) + unit : 'Unavailable';
  const when = time => time && Number.isFinite(new Date(time).getTime()) ? new Date(time).toLocaleString() : 'Unknown';
  function metric(el, label, value, detail) {
    return el('div', { class: 'activity-metric' }, el('dt', {}, label), el('dd', {}, value),
      detail && el('dd', { class: 'activity-detail' }, detail));
  }
  function draw(el, data, panels, control) {
    const metrics = (...items) => el('dl', { class: 'activity-grid' }, ...items);
    const section = (title, ...items) => el('section', { class: 'activity-section' }, el('h3', {}, title), ...items);
    const sensor = (label, key, unit, samples = data) => {
      const stat = samples.averages[key];
      return metric(el, label, fmt(stat.mean, unit), stat.count + (stat.count === 1 ? ' sample' : ' samples'));
    };
    const quality = data.quality;
    const rows = data.tickets.map(t => el('tr', {},
      el('td', {}, t.agent || 'Unassigned'), el('td', {}, t.project), el('td', {}, t.task),
      el('td', {}, t.state), el('td', {}, when(t.since))));
    const shelf = (label, r) => metric(el, label, r ? fmt(r.count) : 'Unavailable',
      r && (r.active + ' active · ' + r.refined + ' refined · ' + r.revisions + ' revisions'));
    const notes = data.reviews?.map(r => el('li', {}, el('small', {}, when(r.at) + ' · ' + r.kind), el('p', {}, r.text)));
    return [
      el('div', { class: 'activity-heading' }, el('h2', {}, 'Activity'), el('small', {}, 'Updated ' + when(data.at))),
      data.availability && el('p', { class: 'activity-muted' }, 'This PC · ' +
        (data.availability.hours || 'All day') + ' · ' + (data.availability.reason || 'Accepting work') +
        ' · ' + fmt(Number.isFinite(data.availability.usedMs) ? data.availability.usedMs / 60000 : null) +
        (data.availability.limit ? ' / ' + data.availability.limit : '') + ' active min today'),
      data.hold && el('p', { class: 'banner' }, 'Admission paused · ' + data.hold),
      metrics(metric(el, 'Coordinator slots occupied', fmt(data.running) + ' / ' + fmt(data.capacity)),
        metric(el, 'Tasks queued', fmt(data.queued)),
        data.worker && metric(el, 'This PC as fleet worker', data.worker.running ? data.worker.inflight + ' model · ' + data.worker.jobs + ' CPU' : 'Stopped'),
        !data.remoteOnly && metric(el, 'Total decode speed', fmt(data.generation.tps, ' tok/s'), 'Total decode speed (all slots, ' + (data.generation?.windowMs ? Math.round(data.generation.windowMs / 1000) + ' s avg' : 'avg') + ')')),
      section('Host resources', el('p', { class: 'activity-muted' }, 'Five-minute averages · sampled every 5 seconds since ' + when(data.sampledSince)),
        metrics(sensor('CPU utilization', 'cpuPct', '%'), sensor('RAM used', 'ramGiB', ' GiB'),
          sensor('Busiest GPU utilization', 'gpuPct', '%'), sensor('Total VRAM used', 'vramGiB', ' GiB'))),
      panels('local', false, !data.remoteOnly),
      data.historyError && el('p', {role:'alert'}, 'History logging failed · ' + data.historyError),
      data.worker && section('Worker access on this PC',
        el('p', {}, data.worker.awaitingEnrollment ? 'Waiting for a new signed invitation' : data.worker.blocked ? 'Fleet access blocked' : data.worker.paused?.reason || 'Fleet access allowed'),
        data.worker.blocked ? [
          !data.worker.awaitingEnrollment && control('Allow new enrollment', '/api/worker/allow-join'),
          el('p', {}, 'To prevent hardware wake, disable Wake on LAN in firmware and on each network adapter. In administrator PowerShell, run'),
          el('code', {}, ".\\setup\\lc-admin-setup.ps1 -HardwareWake Disable"),
          data.worker.canDisableAdapterWake && control('Disable adapter wake as administrator', '/api/worker/disable-wake', {}, 'Disable magic-packet and pattern wake on all physical adapters? Windows may briefly reconnect the network.'),
          control('Check adapter wake settings', '/api/worker/check-wake')
        ] : [
          data.worker.paused ? control('Resume sharing', '/api/worker/resume') : control('Off for the day', '/api/worker/off-day', {}, 'Stop the model and pause new work until explicitly resumed?'),
          control('Block fleet access', '/api/worker/block', {disableAdapters:data.worker.canDisableAdapterWake}, data.worker.canDisableAdapterWake
            ? 'Block this fleet and ask Windows to disable wake on all physical network adapters? A new local enrollment will be required.'
            : 'Disconnect this worker and require a new local enrollment?')
        ]),
      data.machines?.length > 0 && section('Fleet workers', ...data.machines.map(m =>
        el('article', {class:'worker-card'}, el('h4', {}, m.name),
          el('p', {}, m.samples ? (m.samples.paused ? 'Paused' : 'Online') +
            (typeof m.samples.serverUp === 'boolean' ? ' · server ' + (m.samples.serverUp ? 'running' : 'stopped') : '') +
            ' · ' + fmt(m.samples.slots) + ' / ' + fmt(m.samples.capacity) + ' slots' : m.status),
          el('div', {class:'worker-actions'},
            m.samples?.model && control(m.samples.serverUp ? 'Stop server' : 'Start server', '/api/fleet/control',
              {name:m.name, action:m.samples.serverUp ? 'stop' : 'start'}, m.samples.serverUp && 'Stop the model and pause new work on ' + m.name + '?'),
            m.samples?.model === false && m.samples.paused === 'day' && control('Resume sharing', '/api/fleet/control', {name:m.name,action:'resume'}),
            !m.samples && m.canWake && control('Wake PC', '/api/fleet/control', {name:m.name,action:'wake'}),
            m.samples?.canPowerOff && control('Shut down PC', '/api/fleet/control', {name:m.name,action:'power-off'}, 'Shut down ' + m.name + '?')),
          panels(m.name, true, data.machines.length <= 3)))),
      section('Worker queue', rows.length ? el('div', { class: 'activity-table' }, el('table', {},
        el('thead', {}, el('tr', {}, ['Lead', 'Project', 'Task', 'State', 'Since'].map(t => el('th', { scope: 'col' }, t)))),
        el('tbody', {}, rows))) : el('p', {}, 'No workers are running or queued.'),
        data.running + data.queued > rows.length && el('small', {}, 'Showing the first ' + rows.length + ' tickets.')),
      section('Local edit outcomes · ' + data.project,
        el('p', { class: 'activity-muted' }, 'Latest ' + quality.observed + ' task results from observed waves · updated ' + when(data.detailsAt)),
        metrics(metric(el, 'Accepted unchanged (v5)', quality.reviewed ? fmt(100 * quality.acceptedUnchanged / quality.reviewed, '%') : 'No reviews',
          quality.acceptedUnchanged + ' of ' + quality.reviewed + ' recorded checker verdicts'), metric(el, 'Applied', fmt(quality.applied)), metric(el, 'Checker repaired (v5)', fmt(quality.checkerFixed)),
          metric(el, 'Escalated', fmt(quality.escalated)), metric(el, 'No change needed', fmt(quality.noOp))),
        quality.unreadable > 0 && el('small', {}, quality.unreadable + ' unreadable or oversized results excluded.')),
      section('Rule library', metrics(shelf('Project rules', data.projectRules), shelf('Shared rules', data.globalRules))),
      section('Recent review suggestions', notes?.length ? el('ul', { class: 'activity-notes' }, notes) :
        el('p', {}, notes ? 'No suggestions recorded by the periodic reviewer yet.' : 'Review records unavailable.')),
      data.alerts.length > 0 && section('Open monitor alerts', el('ul', {}, data.alerts.map(a => el('li', {}, a.severity + ' · ' + a.title)))),
    ].filter(Boolean);
  }
  function mount(container, { api, el, updateServer }) {
    let live = true, busy = false, timer, last, largeFleet;
    const status = el('p', { role: 'status' }, 'Reading activity…');
    const body = el('div', { class: 'activity-panel' });
    const message = el('p', { role:'status', class:'action-message' });
    container.append(message, status, body);
    const histories = new Map();
    function panels(name, remote, open) {
      if (!histories.has(name)) histories.set(name, window.LCHistory.panel(el, api, name, remote, open));
      const panel = histories.get(name); panel.refresh(false);
      return panel.node;
    }
    function control(label, route, payload, question) {
      const btn = el('button', {class:'button', onclick: async () => {
        if (question && !window.confirm(question)) return;
        btn.disabled = true;
        message.textContent = label + '…';
        try {
          const r = await api('POST', route, payload);
          message.textContent = r.sent ? (r.sent.length ? 'Wake packet sent to ' + r.sent.join(', ') : 'Wake skipped by fleet policy') : r.output || 'Done';
          if (route === '/api/worker/block' && payload.disableAdapters) {
            try { message.textContent += ' ' + (await api('POST','/api/worker/disable-wake',{})).output; }
            catch (e) { message.textContent += ' Adapter wake still needs attention. ' + e.message; }
          }
          last = null; await refresh();
        } catch (e) { message.textContent = e.message; }
        finally { btn.disabled = false; }
      }}, label);
      return btn;
    }
    async function refresh() {
      clearTimeout(timer);
      if (!live || document.hidden || busy) return;
      busy = true;
      try {
        const data = await api('GET', '/api/activity');
        if (!live || document.hidden) return;
        if (typeof data.serverUp === 'boolean') updateServer?.(data.serverUp);
        const large = (data.machines?.length || 0) > 3;
        if (large !== largeFleet) {
          for (const [name, panel] of histories) if (name !== 'local') panel.node.open = !large;
          largeFleet = large;
        }
        if (data.at !== last) body.replaceChildren(...draw(el, data, panels, control));
        last = data.at;
        status.textContent = '';
        status.hidden = true;
      } catch (err) {
        if (!live) return;
        status.hidden = false;
        status.textContent = 'Activity unavailable. ' + err.message + (last ? ' · Last update ' + when(last) : '');
      } finally {
        busy = false;
        if (live && !document.hidden) timer = setTimeout(refresh, 5000);
      }
    }
    document.addEventListener('visibilitychange', refresh);
    refresh();
    return { unmount() {
      live = false; clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    } };
  }
  window.LCActivity = { mount };
})();
