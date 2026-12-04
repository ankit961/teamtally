// Small, dependency-free chart helpers. Every label is inserted with textContent.
// Entrance animations are pure CSS and only play inside a `.anim` container (not on auto-refresh).
const SVG = 'http://www.w3.org/2000/svg';

function apply(el, props, isSvg) {
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' && !isSvg) el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
}

export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  apply(el, props, false);
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

export function s(tag, props = {}, ...kids) {
  const el = document.createElementNS(SVG, tag);
  apply(el, props, true);
  for (const kid of kids.flat(Infinity)) if (kid) el.append(kid);
  return el;
}

const stagger = (el, i) => {
  el.style.setProperty('--i', String(Math.min(i, 40)));
  return el;
};

// ---------------------------------------------------------------- numbers

const trim = (x) => (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(1)).replace(/\.0$/, '');
export function compact(n) {
  const v = Number(n) || 0;
  const a = Math.abs(v);
  if (a >= 1e9) return `${trim(v / 1e9)}B`;
  if (a >= 1e6) return `${trim(v / 1e6)}M`;
  if (a >= 1e4) return `${trim(v / 1e3)}K`;
  return Math.round(v).toLocaleString();
}
export const full = (n) => Math.round(Number(n) || 0).toLocaleString();
export function percent(x) {
  const v = (Number(x) || 0) * 100;
  return `${(v >= 10 || v === 0 ? v.toFixed(0) : v.toFixed(1)).replace(/\.0$/, '')}%`;
}

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Count a number up to its value; instant when not animating or when the viewer prefers less motion.
export function countUp(el, to, fmt = compact, animate = true) {
  if (!animate || reducedMotion() || !Number.isFinite(to)) {
    el.textContent = fmt(to);
    return el;
  }
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / 800);
    el.textContent = fmt(to * (1 - (1 - t) ** 3));
    if (t < 1) requestAnimationFrame(step);
  };
  el.textContent = fmt(0);
  requestAnimationFrame(step);
  return el;
}

function nice(max, ticks = 4) {
  if (!(max > 0)) return { max: 4, step: 1 };
  const raw = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const f = raw / mag;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  return { max: Math.ceil(max / step - 1e-9) * step, step };
}

// ---------------------------------------------------------------- tooltip

let tipEl = null;
const tip = () => {
  if (!tipEl) {
    tipEl = document.getElementById('tip') || document.body.appendChild(h('div', { id: 'tip', class: 'tip', role: 'tooltip' }));
  }
  return tipEl;
};

export function showTip(at, content) {
  const t = tip();
  t.replaceChildren();
  if (content.title) t.append(h('div', { class: 'tip-title', text: content.title }));
  for (const r of content.rows || []) {
    t.append(h('div', { class: 'tip-row' },
      r.cls ? h('span', { class: `tip-key ${r.cls}` }) : null,
      h('strong', { text: r.value }),
      h('span', { class: 'tip-label', text: r.label })));
  }
  if (content.foot) t.append(h('div', { class: 'tip-foot', text: content.foot }));
  t.hidden = false;
  const box = t.getBoundingClientRect();
  let x = at.x + 14;
  let y = at.y + 14;
  if (x + box.width > window.innerWidth - 8) x = at.x - box.width - 14;
  if (y + box.height > window.innerHeight - 8) y = at.y - box.height - 14;
  t.style.left = `${Math.max(8, x)}px`;
  t.style.top = `${Math.max(8, y)}px`;
}

export function hideTip() {
  if (tipEl) tipEl.hidden = true;
}

function at(e, el) {
  if (e && e.type === 'pointermove') return { x: e.clientX, y: e.clientY };
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 24) };
}

export function hover(el, content, { enter, leave } = {}) {
  const show = (e) => {
    showTip(at(e, el), content());
    enter?.();
  };
  const hide = () => {
    hideTip();
    leave?.();
  };
  el.addEventListener('pointermove', show);
  el.addEventListener('focus', show);
  el.addEventListener('pointerleave', hide);
  el.addEventListener('blur', hide);
}

// ---------------------------------------------------------------- small pieces

export function legend(series, { onHover } = {}) {
  return h('div', { class: 'legend' }, series.map((sr) => {
    const item = h('span', { class: 'legend-item', tabindex: onHover ? 0 : null },
      h('span', { class: `swatch ${sr.cls}` }), h('span', { text: sr.label }),
      sr.value !== undefined ? h('span', { class: 'legend-value', text: sr.value }) : null);
    if (onHover) {
      item.addEventListener('pointerenter', () => onHover(sr.key));
      item.addEventListener('focus', () => onHover(sr.key));
      item.addEventListener('pointerleave', () => onHover(null));
      item.addEventListener('blur', () => onHover(null));
    }
    return item;
  }));
}

export function avatar(name, size = '') {
  const initials = String(name || '?').trim().split(/\s+/)
    .map((w) => w.match(/[\p{L}\p{N}]/u)?.[0]).filter(Boolean).slice(0, 2).join('').toUpperCase() || '?';
  return h('span', { class: `avatar ${size}`, 'aria-hidden': 'true', text: initials });
}

// Status always pairs a colored dot with words, never color alone.
export function statusPill(status) {
  const extra = status.flags?.length ? ` · ${status.flags.join(' · ')}` : '';
  return h('span', { class: `pill st-${status.code}`, title: `${status.label}${extra}` },
    h('span', { class: 'pill-dot', 'aria-hidden': 'true' }), h('span', { class: 'pill-text', text: `${status.label}${extra}` }));
}

export function liveBadge(count, onClick) {
  if (!count) return null;
  const el = h(onClick ? 'button' : 'span', { class: 'live-badge', type: onClick ? 'button' : null, onclick: onClick || null },
    h('span', { class: 'pulse', 'aria-hidden': 'true' }), `${count} live`);
  return el;
}

// Trend line in the de-emphasis gray; the latest point carries the accent.
export function sparkline(values, cls = 'k1', { width = 132, height = 34 } = {}) {
  const svg = s('svg', { class: 'spark', width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' });
  if (values.length < 2 || !values.some((v) => v > 0)) return svg;
  const max = Math.max(...values);
  const n = values.length;
  const x = (i) => 3 + (i * (width - 8)) / (n - 1);
  const y = (v) => height - 4 - (v / max) * (height - 10);
  const pts = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  svg.append(s('polygon', { class: 'spark-area', points: `${x(0)},${height - 2} ${pts} ${x(n - 1)},${height - 2}` }));
  svg.append(s('polyline', { class: 'spark-line', points: pts, pathLength: 1 }));
  svg.append(s('circle', { class: `spark-dot ${cls}`, cx: x(n - 1), cy: y(values[n - 1]), r: 3.5 }));
  return svg;
}

// ---------------------------------------------------------------- stacked columns over time

function roundedTop(x, y, w, hgt, r) {
  const rr = Math.max(0, Math.min(r, w / 2, hgt));
  return `M${x},${y + hgt}V${y + rr}A${rr},${rr} 0 0 1 ${x + rr},${y}H${x + w - rr}`
    + `A${rr},${rr} 0 0 1 ${x + w},${y + rr}V${y + hgt}Z`;
}

/**
 * buckets: [{ label, title, values: { [seriesKey]: number } }]
 * series:  [{ key, label, cls }] in stack order (bottom first)
 * Returns { highlight(key|null) } so the legend can isolate a series.
 */
export function stackedColumns(host, { buckets, series, ariaLabel }) {
  host.replaceChildren();
  const W = Math.max(280, Math.floor(host.clientWidth || 600));
  const plotH = 230;
  const top = 10;
  const axisH = 26;
  const left = 52;
  const right = W >= 640 && series.length > 1 ? 136 : 12;
  const plotW = W - left - right;
  const totals = buckets.map((b) => series.reduce((a, sr) => a + (b.values[sr.key] || 0), 0));
  const { max, step } = nice(Math.max(0, ...totals));
  const y = (v) => top + plotH - (v / max) * plotH;
  const svg = s('svg', {
    class: 'chart', width: W, height: top + plotH + axisH, viewBox: `0 0 ${W} ${top + plotH + axisH}`,
    role: 'group', 'aria-label': ariaLabel,
  });
  for (let v = 0; v <= max + step / 2; v += step) {
    svg.append(s('line', { class: v === 0 ? 'axis' : 'grid', x1: left, x2: left + plotW, y1: y(v), y2: y(v) }));
    svg.append(s('text', { class: 'tick', x: left - 8, y: y(v), 'text-anchor': 'end', 'dominant-baseline': 'middle', text: compact(v) }));
  }
  const band = plotW / Math.max(1, buckets.length);
  const bw = Math.max(2, Math.min(24, band * 0.62));
  const every = Math.max(1, Math.ceil(buckets.length / Math.max(1, Math.floor(plotW / 64))));
  const marks = [];
  let lastStack = null;

  buckets.forEach((b, i) => {
    const x = left + i * band + (band - bw) / 2;
    const g = stagger(s('g', { class: 'col' }), i);
    const segs = series.map((sr) => ({ sr, v: b.values[sr.key] || 0 })).filter((p) => p.v > 0);
    let acc = 0;
    const placed = [];
    segs.forEach((p, j) => {
      const y0 = y(acc);
      acc += p.v;
      const y1 = y(acc);
      const isTop = j === segs.length - 1;
      const yTop = isTop ? y1 : y1 + 2;            // 2px surface gap between segments
      const hgt = y0 - yTop;
      if (hgt < 0.75) return;
      const shape = isTop
        ? s('path', { d: roundedTop(x, yTop, bw, hgt, 4) })
        : s('rect', { x, y: yTop, width: bw, height: hgt });
      shape.setAttribute('class', `mark ${p.sr.cls}`);
      shape.dataset.series = p.sr.key;
      marks.push(shape);
      g.append(shape);
      placed.push({ sr: p.sr, mid: (yTop + y0) / 2, hgt });
    });
    if (segs.length) lastStack = { x: x + bw, placed };
    const hit = s('rect', {
      class: 'hit', x: left + i * band, y: top, width: band, height: plotH, tabindex: 0,
      'aria-label': `${b.title || b.label}: ${full(totals[i])} tokens`,
    });
    hover(hit, () => ({
      title: b.title || b.label,
      rows: segs.slice().reverse().map((p) => ({ cls: p.sr.cls, value: compact(p.v), label: p.sr.label })),
      foot: segs.length ? `${compact(totals[i])} tokens in total` : 'No usage',
    }), {
      enter: () => { svg.classList.add('hovering'); g.classList.add('hover'); },
      leave: () => { svg.classList.remove('hovering'); g.classList.remove('hover'); },
    });
    g.append(hit);
    svg.append(g);
    if (i % every === 0) {
      svg.append(s('text', { class: 'tick', x: left + i * band + band / 2, y: top + plotH + 18, 'text-anchor': 'middle', text: b.label }));
    }
  });

  if (right > 12 && lastStack) {
    let prevY = Infinity;
    for (const p of lastStack.placed.slice().reverse()) {
      if (p.hgt < 14 || Math.abs(prevY - p.mid) < 15) continue;
      const name = p.sr.label.length > 18 ? `${p.sr.label.slice(0, 17)}…` : p.sr.label;
      svg.append(s('text', { class: 'end-label', x: lastStack.x + 8, y: p.mid, 'dominant-baseline': 'middle', text: name }));
      prevY = p.mid;
    }
  }
  host.append(svg);
  return {
    highlight(key) {
      for (const m of marks) m.classList.toggle('dim', key !== null && m.dataset.series !== key);
    },
  };
}

// ---------------------------------------------------------------- single-series columns

export function columns(host, { items, cls = 'k1', labelEvery = 3, ariaLabel }) {
  host.replaceChildren();
  const W = Math.max(260, Math.floor(host.clientWidth || 480));
  const plotH = 150;
  const top = 8;
  const axisH = 24;
  const left = 48;
  const plotW = W - left - 8;
  const { max, step } = nice(Math.max(0, ...items.map((i) => i.value)), 3);
  const y = (v) => top + plotH - (v / max) * plotH;
  const svg = s('svg', { class: 'chart', width: W, height: top + plotH + axisH, viewBox: `0 0 ${W} ${top + plotH + axisH}`, role: 'group', 'aria-label': ariaLabel });
  for (let v = 0; v <= max + step / 2; v += step) {
    svg.append(s('line', { class: v === 0 ? 'axis' : 'grid', x1: left, x2: left + plotW, y1: y(v), y2: y(v) }));
    svg.append(s('text', { class: 'tick', x: left - 8, y: y(v), 'text-anchor': 'end', 'dominant-baseline': 'middle', text: compact(v) }));
  }
  const band = plotW / items.length;
  const bw = Math.max(2, Math.min(24, band * 0.62));
  items.forEach((it, i) => {
    const x = left + i * band + (band - bw) / 2;
    const g = stagger(s('g', { class: 'col' }), i);
    const hgt = y(0) - y(it.value);
    if (hgt >= 0.75) g.append(s('path', { class: `mark ${cls}`, d: roundedTop(x, y(it.value), bw, hgt, 4) }));
    const hit = s('rect', { class: 'hit', x: left + i * band, y: top, width: band, height: plotH, tabindex: 0, 'aria-label': `${it.title}: ${full(it.value)} tokens` });
    hover(hit, () => ({ title: it.title, rows: [{ cls, value: compact(it.value), label: 'tokens' }] }), {
      enter: () => { svg.classList.add('hovering'); g.classList.add('hover'); },
      leave: () => { svg.classList.remove('hovering'); g.classList.remove('hover'); },
    });
    g.append(hit);
    svg.append(g);
    if (i % labelEvery === 0) {
      svg.append(s('text', { class: 'tick', x: left + i * band + band / 2, y: top + plotH + 17, 'text-anchor': 'middle', text: it.label }));
    }
  });
  host.append(svg);
}

// ---------------------------------------------------------------- ranked horizontal bars

export function barList(host, rows, { cls = 'k1', empty = 'Nothing in this range.' } = {}) {
  host.replaceChildren();
  if (!rows.length) {
    host.append(h('p', { class: 'empty', text: empty }));
    return;
  }
  const max = Math.max(1, ...rows.map((r) => r.value));
  host.append(h('div', { class: 'barlist' }, rows.map((r, i) => {
    const bar = stagger(h('span', { class: `bar ${r.cls || cls}` }), i);
    bar.style.width = `${Math.max(0.6, (r.value / max) * 100)}%`;
    const row = h('div', {
      class: `barlist-row${r.onClick ? ' clickable' : ''}`, tabindex: 0,
      role: r.onClick ? 'button' : null, 'aria-label': `${r.label}: ${full(r.value)} tokens`,
    },
    h('div', { class: 'barlist-name' }, h('span', { class: 'name', text: r.label }), r.sub ? h('span', { class: 'sub', text: r.sub }) : null),
    h('div', { class: 'barlist-track' }, bar),
    h('div', { class: 'barlist-value', text: compact(r.value) }));
    if (r.tip) hover(row, () => r.tip);
    if (r.onClick) {
      row.addEventListener('click', r.onClick);
      row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); r.onClick(); } });
    }
    return row;
  })));
}

// ---------------------------------------------------------------- one whole split into parts

export function segmented(host, parts, { empty = 'Nothing in this range.', amounts = false } = {}) {
  host.replaceChildren();
  const live = parts.filter((p) => p.value > 0);
  const total = live.reduce((a, p) => a + p.value, 0);
  if (!total) {
    host.append(h('p', { class: 'empty', text: empty }));
    return;
  }
  const W = host.clientWidth || 400;
  const printed = new Set();
  const bar = h('div', { class: 'segbar', role: 'img', 'aria-label': live.map((p) => `${p.label} ${percent(p.value / total)}`).join(', ') });
  live.forEach((p, i) => {
    const share = p.value / total;
    const block = stagger(h('div', { class: `seg ${p.cls}`, tabindex: 0 }), i);
    block.style.flexGrow = String(share);
    const text = percent(share);
    if (share * W >= text.length * 8 + 18) {
      block.append(h('span', { class: 'seg-label', text }));
      printed.add(p.key);
    }
    hover(block, () => ({ title: p.label, rows: [{ cls: p.cls, value: compact(p.value), label: `tokens · ${percent(share)}` }] }));
    bar.append(block);
  });
  host.append(bar, h('div', { class: 'legend' }, live.map((p) => h('span', { class: 'legend-item' },
    h('span', { class: `swatch ${p.cls}` }),
    h('span', { text: printed.has(p.key) ? p.label : `${p.label} ${percent(p.value / total)}` }),
    amounts ? h('span', { class: 'legend-value', text: compact(p.value) }) : null))));
}

export function thinSplit(parts, label) {
  const total = parts.reduce((a, p) => a + p.value, 0);
  const bar = h('div', { class: 'thinbar', role: 'img', 'aria-label': label });
  parts.forEach((p, i) => {
    if (!(p.value > 0)) return;
    const seg = stagger(h('span', { class: `thin ${p.cls}` }), i);
    seg.style.flexGrow = String(p.value / total);
    bar.append(seg);
  });
  return bar;
}

// ---------------------------------------------------------------- tables

export function table(cols, rows, { empty = 'Nothing in this range.', onRow } = {}) {
  if (!rows.length) return h('p', { class: 'empty', text: empty });
  return h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {}, cols.map((c) => h('th', { class: c.num ? 'num' : null, scope: 'col', text: c.label })))),
    h('tbody', {}, rows.map((r, i) => {
      const tr = stagger(h('tr', { class: onRow ? 'clickable' : null }, cols.map((c) => {
        const v = c.render ? c.render(r) : r[c.key];
        return h('td', { class: c.num ? 'num' : c.cls || null, title: c.title ? c.title(r) : null },
          v instanceof Node ? v : (v === null || v === undefined || v === '' ? '–' : String(v)));
      })), i);
      if (onRow) tr.addEventListener('click', (e) => { if (!e.target.closest('button, a, input, select')) onRow(r); });
      return tr;
    }))));
}
