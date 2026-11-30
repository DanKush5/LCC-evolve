(function () {
  'use strict';
  const series = [
    ['gpuPct', 'GPU utilization', '%'], ['slots', 'Occupied slots', ''], ['cpuPct', 'CPU utilization', '%'],
    ['ramGiB', 'RAM used', ' GiB'], ['vramGiB', 'VRAM used', ' GiB'], ['capacity', 'Slot capacity', ''],
    ['modelSlots','Occupied model slots',''], ['modelCapacity','Model slot capacity',''], ['queued', 'Queued tasks', ''], ['tps', 'Decode speed', ' tok/s']
  ];
  const svg = (tag, attrs) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
    return node;
  };
  const num = value => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
  function chart(el, data, key, label, unit) {
    const points = data.points.filter(p => Number.isFinite(p[key]));
    const last = points.at(-1);
    const box = el('figure', { class: 'history-chart' }, el('figcaption', {}, label,
      el('strong', {}, last ? num(last[key]) + unit : 'Unavailable')));
    if (!last) return box;
    const max = unit === '%' ? 100 : Math.max(1, ...points.map(p => p[key]));
    const plot = svg('svg', {viewBox:'0 0 280 60', preserveAspectRatio:'none', role:'img',
      'aria-label': label + ', range zero to ' + num(max) + unit + ', latest ' + num(last[key]) + unit});
    let prev, d = '';
    for (const p of points) {
      const x = 3 + 274 * (p.at - data.start) / (data.end - data.start);
      const y = 56 - 52 * p[key] / max;
      d += (!prev || p.at - prev.at > data.step * 1.6 ? ' M' : ' L') + x + ',' + y;
      const dot = svg('circle', {cx:x, cy:y, r:1.8, fill:'currentColor'});
      const title = svg('title', {}); title.textContent = new Date(p.at).toLocaleString() + ' · ' + num(p[key]) + unit;
      dot.append(title); plot.append(dot); prev = p;
    }
    plot.prepend(svg('path', {d, fill:'none', stroke:'currentColor','stroke-width':1.7,'vector-effect':'non-scaling-stroke'}));
    box.append(plot, el('small', {}, '0 – ' + num(max) + unit));
    return box;
  }
  function panel(el, api, machine, remote, expanded) {
    const plot = el('div', { class:'history-grid history-row' });
    const caption = el('small', {});
    const select = el('select', { 'aria-label': machine + ' history timeline' },
      ...[['hour','Last hour'],['day','Last 24 hours'],['week','Last 7 days']].map(([v,t]) => el('option',{value:v},t)));
    const node = el('details', {open:expanded, class:'history-panel'}, el('summary', {}, 'Resource history'),
      el('div',{class:'history-tools'}, select, caption), plot);
    let sequence = 0, updated = 0;
    async function refresh(force) {
      if (!node.open || (!force && Date.now() - updated < (select.value === 'hour' ? 4000 : 55000))) return;
      const seq = ++sequence;
      try {
        const r = await api('GET','/api/history?range=' + select.value + '&machine=' + encodeURIComponent(machine));
        if (seq !== sequence) return;
        updated = Date.now();
        const fmt = t => new Date(t).toLocaleString(undefined, {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
        caption.textContent = fmt(r.start) + ' – ' + fmt(r.end) + ' · ' + Math.round(r.step / 60000) + ' min averages';
        // One row, four charts: GPU, occupied slots, decode speed, queued tasks.
        const slotKey = r.points.some(p => Number.isFinite(p.modelSlots)) ? 'modelSlots' : 'slots';
        plot.replaceChildren(...[['gpuPct','GPU use','%'],[slotKey,'Occupied slots',''],['tps','Decode speed',' tok/s'],['queued','Queued tasks','']]
          .map(([key,label,unit]) => chart(el,r,key,label,unit)));
      } catch (e) { if (seq === sequence) caption.textContent = 'History unavailable · ' + e.message; }
    }
    select.onchange = () => refresh(true);
    node.ontoggle = () => refresh(false);
    return { node, refresh };
  }
  window.LCHistory = { panel, chart };
})();
