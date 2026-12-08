/* RangeLab front-end — vanilla JS, no libraries. */
'use strict';

const $ = (id) => document.getElementById(id);
const fmtUsd = (n) => '$' + Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const fmtPct = (n) => (n >= 0 ? '+' : '') + Number(n).toFixed(2) + '%';
const fmtNum = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });

let presets = [];
let currentPool = null;

async function api(path) {
  const res = await fetch(path);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function setStatus(msg, isErr) {
  const el = $('status');
  el.textContent = msg;
  el.classList.toggle('err', !!isErr);
}

async function init() {
  try {
    const { presets: ps } = await api('/api/presets');
    presets = ps;
    $('preset').innerHTML = ps.map((p, i) =>
      `<option value="${i}">${p.label}</option>`).join('');
    currentPool = ps[0].poolAddress;
    await loadPool(currentPool);
  } catch (e) {
    setStatus('Failed to load presets: ' + e.message, true);
  }
}

async function loadPool(address) {
  setStatus('Loading pool…');
  try {
    const { pool } = await api('/api/pool/' + encodeURIComponent(address));
    currentPool = pool.address;
    $('pool-info').innerHTML =
      `<b>${pool.name}</b> · DEX: ${pool.dex || 'unknown'} · ` +
      `price <b>$${fmtNum(pool.baseTokenPriceUsd)}</b> · ` +
      `TVL <b>${fmtUsd(pool.reserveInUsd)}</b> · ` +
      `24h volume <b>${fmtUsd(pool.volume24hUsd)}</b> · ` +
      `24h change <b>${pool.priceChange24hPct == null ? 'n/a' : fmtPct(pool.priceChange24hPct)}</b><br>` +
      `<span style="color:#667085">Pool: ${pool.address} · created ${pool.poolCreatedAt || 'unknown'}</span>`;
    setStatus('');
  } catch (e) {
    $('pool-info').textContent = 'Could not load pool: ' + e.message;
    setStatus('Pool load failed: ' + e.message, true);
  }
}

function drawChart(daily, capital) {
  const cv = $('chart');
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  const padL = 70, padR = 16, padT = 14, padB = 26;
  const xs = daily.map((_, i) => padL + (i / Math.max(1, daily.length - 1)) * (W - padL - padR));
  const vals = daily.flatMap((d) => [d.equity, d.hodlValue]);
  let min = Math.min(...vals, capital), max = Math.max(...vals, capital);
  const span = (max - min) || 1;
  min -= span * 0.05; max += span * 0.05;
  const y = (v) => padT + (1 - (v - min) / (max - min)) * (H - padT - padB);

  // gridlines + y labels
  ctx.strokeStyle = '#eef1f4'; ctx.fillStyle = '#667085'; ctx.font = '12px sans-serif';
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let g = 0; g <= 4; g++) {
    const v = min + (span * 1.1 * g) / 4;
    const yy = y(v);
    ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(W - padR, yy); ctx.stroke();
    ctx.fillText('$' + Math.round(v).toLocaleString('en-US'), padL - 6, yy);
  }
  // entry-capital line
  ctx.strokeStyle = '#d0d5dd'; ctx.setLineDash([4, 4]);
  ctx.beginPath(); ctx.moveTo(padL, y(capital)); ctx.lineTo(W - padR, y(capital)); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#667085'; ctx.textAlign = 'left';
  ctx.fillText('start ' + daily[0].t, padL, H - 8);
  ctx.textAlign = 'right';
  ctx.fillText('end ' + daily[daily.length - 1].t, W - padR, H - 8);

  const line = (key, color) => {
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.beginPath();
    daily.forEach((d, i) => { i ? ctx.lineTo(xs[i], y(d[key])) : ctx.moveTo(xs[i], y(d[key])); });
    ctx.stroke();
  };
  line('hodlValue', '#667085');
  line('equity', '#0f7a4d');
}

let lastOptimizer = null;
let optimizerExpanded = false;

function renderOptimizer() {
  if (!lastOptimizer) return;
  const { results, meta } = lastOptimizer;
  const shown = optimizerExpanded ? results : results.slice(0, 8);
  $('optimizer').querySelector('tbody').innerHTML = shown.map((o, i) =>
    `<tr class="${i === 0 ? 'best' : ''}"><td>${o.label} ($${fmtNum(o.lower)} – $${fmtNum(o.upper)})</td>` +
    `<td>${fmtPct(o.netReturnPct)}</td><td>${fmtUsd(o.feesEarned)}</td>` +
    `<td>${fmtUsd(o.impermanentLoss)}</td><td>${o.timeInRangePct.toFixed(1)}%</td>` +
    `<td>${o.maxDrawdownPct.toFixed(1)}%</td><td>${(o.share * 100).toFixed(3)}%</td></tr>`).join('');
  $('optimizer-meta').textContent =
    `Tested ${meta.tested} ranges · best ${meta.best.label} (${fmtPct(meta.best.netReturnPct)}) · ` +
    `worst ${meta.worst.label} (${fmtPct(meta.worst.netReturnPct)}) · share ` +
    (meta.shareMode === 'auto'
      ? 'recomputed per width from pool TVL'
      : 'manual override, same for all widths');
  const toggle = $('optimizer-toggle');
  toggle.hidden = results.length <= 8;
  toggle.textContent = optimizerExpanded ? 'Show best 8' : `Show all ${results.length} ranges`;
}

function renderResults(data) {
  const s = data.summary;
  $('results').hidden = false;
  $('result-meta').textContent =
    `· ${data.pool.name} · ${s.startDate} → ${s.endDate} (${s.days} days) · ` +
    `entry $${fmtNum(s.entryPrice)} → $${fmtNum(s.finalPrice)} (${fmtPct(s.priceChangePct)}) · ` +
    `source: ${data.dataSource === 'pool-ohlcv' ? 'pool OHLCV (price + volume)' : 'CoinGecko market_chart + flat volume (fallback)'}`;
  const card = (k, v, cls) =>
    `<div class="stat"><div class="k">${k}</div><div class="v ${cls || ''}">${v}</div></div>`;
  $('summary').innerHTML =
    card('Net return', fmtPct(s.netReturnPct), s.netReturnPct >= 0 ? 'good' : 'bad') +
    card('Net P&L', fmtUsd(s.netPnl), s.netPnl >= 0 ? 'good' : 'bad') +
    card('Final value', fmtUsd(s.finalPositionValue + s.feesEarned)) +
    card('Fees earned (est.)', fmtUsd(s.feesEarned)) +
    card('Impermanent loss', fmtUsd(s.impermanentLoss), s.impermanentLoss < 0 ? 'bad' : 'good') +
    card('HODL would be', fmtUsd(s.finalHodlValue)) +
    card('LP vs HODL', fmtPct(s.vsHodlPct), s.vsHodlPct >= 0 ? 'good' : 'bad') +
    card('Time in range', s.timeInRangePct.toFixed(1) + '%') +
    card('Max drawdown', s.maxDrawdownPct.toFixed(1) + '%', 'bad') +
    card('Pool fee APR now', (data.params.impliedPoolFeeApr * 100).toFixed(0) + '%') +
    card('Your liquidity share', (s.share * 100).toFixed(3) + '%');

  // chart data needs dates: rebuild from daily timestamps
  const daily = data.daily.map((d) => ({ ...d, t: new Date(d.t * 1000).toISOString().slice(0, 10) }));
  drawChart(daily, s.capital);

  lastOptimizer = { results: data.optimizer, meta: data.optimizerMeta };
  optimizerExpanded = false;
  renderOptimizer();

  $('assumptions').innerHTML =
    data.assumptions.map((a) => `<li>${a}</li>`).join('') +
    `<li>${data.params.shareNote}</li>` +
    `<li>Range tested: $${fmtNum(data.params.rangeLower)} – $${fmtNum(data.params.rangeUpper)} ` +
    `(entry $${fmtNum(data.params.entryPrice)}), fee tier ${(data.params.feeTier * 100).toFixed(2)}%.</li>`;
  $('results').scrollIntoView({ behavior: 'smooth' });
}

async function runBacktest() {
  if (!currentPool) { setStatus('Load a pool first.', true); return; }
  const btn = $('run');
  btn.disabled = true;
  setStatus('Running backtest — fetching real CoinGecko data…');
  try {
    const q = new URLSearchParams({
      pool: currentPool,
      capital: $('capital').value,
      lowerPct: $('lower-pct').value,
      upperPct: $('upper-pct').value,
      days: $('days').value,
      feeTier: $('fee-tier').value,
      concentrationPct: $('concentration-pct').value,
      shareMode: $('share-mode').value,
      sharePct: $('share-pct').value,
    });
    const data = await api('/api/backtest?' + q.toString());
    renderResults(data);
    setStatus('Done.');
  } catch (e) {
    setStatus('Backtest failed: ' + e.message, true);
  } finally {
    btn.disabled = false;
  }
}

$('load-preset').addEventListener('click', () => {
  loadPool(presets[+ $('preset').value].poolAddress);
});
$('load-custom').addEventListener('click', () => {
  const a = $('custom-pool').value.trim();
  if (a) loadPool(a);
});
$('search-btn').addEventListener('click', async () => {
  const q = $('search-q').value.trim();
  if (q.length < 2) return;
  setStatus('Searching…');
  try {
    const { results } = await api('/api/search?q=' + encodeURIComponent(q));
    const sel = $('search-results');
    sel.innerHTML = results.map((r, i) =>
      `<option value="${i}">${r.name} · vol24 ${fmtUsd(r.volume24hUsd)} · TVL ${fmtUsd(r.reserveInUsd)}</option>`).join('');
    sel.hidden = false; $('load-search').hidden = false;
    sel._results = results;
    setStatus(results.length ? '' : 'No pools found.');
  } catch (e) { setStatus('Search failed: ' + e.message, true); }
});
$('load-search').addEventListener('click', () => {
  const sel = $('search-results');
  const r = sel._results && sel._results[+sel.value];
  if (r) loadPool(r.address);
});
$('share-mode').addEventListener('change', () => {
  $('share-pct-wrap').hidden = $('share-mode').value !== 'manual';
});
$('optimizer-toggle').addEventListener('click', () => {
  optimizerExpanded = !optimizerExpanded;
  renderOptimizer();
});
async function runCompare() {
  if (!currentPool) { setStatus('Load a pool first.', true); return; }
  const btn = $('compare');
  btn.disabled = true;
  setStatus('Comparing pools — fetching real CoinGecko data for all 3 presets…');
  try {
    const q = new URLSearchParams({
      capital: $('capital').value,
      lowerPct: $('lower-pct').value,
      upperPct: $('upper-pct').value,
      days: $('days').value,
      feeTier: $('fee-tier').value,
      concentrationPct: $('concentration-pct').value,
      shareMode: $('share-mode').value,
      sharePct: $('share-pct').value,
    });
    const data = await api('/api/compare?' + q.toString());
    renderCompare(data);
    setStatus('Done.');
  } catch (e) {
    setStatus('Compare failed: ' + e.message, true);
  } finally {
    btn.disabled = false;
  }
}

function renderCompare(data) {
  const pools = data.pools;
  $('compare-results').hidden = false;
  $('compare-meta').textContent =
    `· $${fmtNum(data.params.capital)} · ±${data.params.lowerPct}% / +${data.params.upperPct}% · ` +
    `${data.params.days} days · fee tier ${(data.params.feeTier * 100).toFixed(2)}%`;
  const best = pools[0];
  $('compare-best').innerHTML =
    `Best pool for this range: <b>${best.label}</b> — net ` +
    `<b>${fmtPct(best.summary.netReturnPct)}</b> (${fmtUsd(best.summary.netPnl)})`;
  $('compare-head').innerHTML = '<th>Metric</th>' + pools.map((p) =>
    `<th class="${p.best ? 'best-col' : ''}">${p.label}${p.best ? ' ★ Best' : ''}</th>`).join('');
  const rows = [
    ['Net return', (s) => fmtPct(s.netReturnPct), (s) => s.netReturnPct >= 0 ? 'good' : 'bad'],
    ['Net P&L', (s) => fmtUsd(s.netPnl), (s) => s.netPnl >= 0 ? 'good' : 'bad'],
    ['Fees earned (est.)', (s) => fmtUsd(s.feesEarned)],
    ['Impermanent loss', (s) => fmtUsd(s.impermanentLoss), (s) => s.impermanentLoss < 0 ? 'bad' : 'good'],
    ['HODL return', (s) => fmtPct(s.hodlReturnPct)],
    ['LP vs HODL', (s) => fmtPct(s.vsHodlPct), (s) => s.vsHodlPct >= 0 ? 'good' : 'bad'],
    ['Time in range', (s) => s.timeInRangePct.toFixed(1) + '%'],
    ['Max drawdown', (s) => s.maxDrawdownPct.toFixed(1) + '%'],
    ['Pool fee APR now', (s, p) => (p.impliedPoolFeeApr * 100).toFixed(0) + '%'],
    ['Your liquidity share', (s) => (s.share * 100).toFixed(3) + '%'],
    ['Entry price', (s) => '$' + fmtNum(s.entryPrice)],
    ['Window', (s) => `${s.startDate} → ${s.endDate}`],
  ];
  $('compare-body').innerHTML = rows.map(([label, fmt, cls]) =>
    `<tr><td>${label}</td>` + pools.map((p) => {
      const c = cls ? cls(p.summary, p) : '';
      const bestCol = p.best ? ' best-col' : '';
      return `<td class="${c}${bestCol}">${fmt(p.summary, p)}</td>`;
    }).join('') + '</tr>').join('');
  $('compare-results').scrollIntoView({ behavior: 'smooth' });
}

$('run').addEventListener('click', runBacktest);
$('compare').addEventListener('click', runCompare);

init();
