/**
 * verify.js — end-to-end smoke test against the LIVE server + real CoinGecko data.
 * Starts the server on a scratch port, runs a backtest for the default Orca
 * SOL/USDC pool (90 days, ±20% range, $10,000, 0.25% fee tier), prints the
 * summary, then shuts the server down. Exit code 0 = pass.
 */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const PORT = 3457;
const BASE = `http://127.0.0.1:${PORT}`;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function get(p, timeoutMs = 60000) {
  const res = await fetch(BASE + p, { signal: AbortSignal.timeout(timeoutMs) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GET ${p} -> HTTP ${res.status}: ${body.error || JSON.stringify(body).slice(0, 200)}`);
  return body;
}

(async () => {
  const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  server.stdout.on('data', (d) => { out += d; });
  server.stderr.on('data', (d) => { out += d; });
  const fail = (msg) => { console.error('FAIL:', msg); console.error(out); server.kill(); process.exit(1); };
  try {
    // Wait for the server to answer /api/health.
    let up = false;
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      try { await get('/api/health', 3000); up = true; break; } catch { /* retry */ }
    }
    if (!up) fail('server did not come up');

    const health = await get('/api/health');
    console.log('health:', JSON.stringify(health));

    const pool = await get('/api/pool/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE');
    console.log('pool:', pool.pool.name, '| dex:', pool.pool.dex,
      '| price:', pool.pool.baseTokenPriceUsd, '| TVL:', Math.round(pool.pool.reserveInUsd),
      '| vol24:', Math.round(pool.pool.volume24hUsd));

    const bt = await get('/api/backtest?pool=Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE' +
      '&capital=10000&lowerPct=20&upperPct=20&days=90&feeTier=0.0025&shareMode=auto', 120000);
    const s = bt.summary;
    console.log('--- backtest: Orca SOL/USDC, $10,000, ±20%, 90d, 0.25% fee ---');
    console.log(`window      : ${s.startDate} -> ${s.endDate} (${s.days} days)`);
    console.log(`entry price : $${s.entryPrice.toFixed(2)} -> final $${s.finalPrice.toFixed(2)} (${s.priceChangePct.toFixed(1)}%)`);
    console.log(`net return  : ${s.netReturnPct.toFixed(2)}%  (net PnL $${s.netPnl.toFixed(2)})`);
    console.log(`fees earned : $${s.feesEarned.toFixed(2)} (estimate)`);
    console.log(`IL vs HODL  : $${s.impermanentLoss.toFixed(2)}`);
    console.log(`HODL return : ${s.hodlReturnPct.toFixed(2)}% | LP vs HODL: ${s.vsHodlPct.toFixed(2)}%`);
    console.log(`time in range: ${s.timeInRangePct.toFixed(1)}% | max DD: ${s.maxDrawdownPct.toFixed(1)}%`);
    console.log(`share       : ${(s.share * 100).toFixed(4)}%`);
    console.log('--- range optimizer (same capital/window, best 8 of 42) ---');
    for (const o of bt.optimizer.slice(0, 8)) {
      console.log(`  ${o.label.padEnd(18)} net ${o.netReturnPct.toFixed(2)}%  fees $${o.feesEarned.toFixed(2)}  ` +
        `IL $${o.impermanentLoss.toFixed(2)}  in-range ${o.timeInRangePct.toFixed(0)}%  ` +
        `share ${(o.share * 100).toFixed(3)}%`);
    }
    console.log(`optimizer meta: tested ${bt.optimizerMeta.tested} · mode ${bt.optimizerMeta.shareMode} · ` +
      `best ${bt.optimizerMeta.best.label} ${bt.optimizerMeta.best.netReturnPct.toFixed(2)}% · ` +
      `worst ${bt.optimizerMeta.worst.label} ${bt.optimizerMeta.worst.netReturnPct.toFixed(2)}%`);
    console.log('dataSource  :', bt.dataSource);
    console.log('daily rows  :', bt.daily.length, `(points: ${s.points}, hourly candles)`);

    // Sanity assertions (fail loudly instead of silently passing).
    const assert = (cond, msg) => { if (!cond) fail('assertion failed: ' + msg); };
    assert(Number.isFinite(s.netReturnPct), 'netReturnPct must be finite');
    assert(s.feesEarned >= 0, 'fees must be >= 0');
    assert(bt.optimizer.length === 42, 'optimizer must test 42 ranges');
    assert(bt.optimizerMeta.tested === 42, 'optimizer meta must report 42 tested');
    assert(bt.optimizerMeta.shareMode === 'auto', 'default run must recompute share per width');
    assert(bt.optimizerMeta.best.label === bt.optimizer[0].label, 'meta best must match first row');
    // Regression test for the per-width share fix: the same capital buys more
    // liquidity in a narrow range, so its fee share must be clearly larger
    // than a wide range's. A constant share across widths would fail this.
    const shares = bt.optimizer.map((o) => o.share);
    assert(Math.max(...shares) > Math.min(...shares) * 2, 'per-width share must vary');
    assert(bt.optimizer.every((o, i, a) => i === 0 || o.netReturnPct <= a[i - 1].netReturnPct),
      'optimizer rows must be ranked best-first');
    assert(bt.daily.length === s.points, 'daily rows must match summary points');
    assert(s.points >= s.days * 20, 'hourly series must have ~24 points per day');
    assert(s.days >= 80 && s.days <= 100, 'expected a ~90-day window');
    assert(bt.dataSource === 'pool-ohlcv', 'expected pool OHLCV as the data source');
    // Sanity band: a 90-day LP backtest on this pair must not print fantasy
    // numbers. (The first version of the fee model overstated fee share ~10x
    // and printed +936%; the concentrated-liquidity fix must hold.)
    assert(Math.abs(s.netReturnPct) < 300, `netReturnPct ${s.netReturnPct}% outside sanity band`);
    assert(s.feesEarned < s.capital * 3, 'fees earned implausibly large vs capital');
    // --- multi-pool compare: same params, 3 presets, ranked best-first ---
    const cmp = await get('/api/compare?capital=10000&lowerPct=20&upperPct=20&days=90&feeTier=0.0025&shareMode=auto', 180000);
    console.log('--- compare: 3 preset pools, same $10,000 / ±20% / 90d / 0.25% ---');
    for (const p of cmp.pools) {
      const s2 = p.summary;
      console.log(`  ${p.id.padEnd(18)} net ${s2.netReturnPct.toFixed(2)}%  PnL $${s2.netPnl.toFixed(2)}  ` +
        `fees $${s2.feesEarned.toFixed(2)}  IL $${s2.impermanentLoss.toFixed(2)}  ` +
        `HODL ${s2.hodlReturnPct.toFixed(2)}%  in-range ${s2.timeInRangePct.toFixed(1)}%  ` +
        `maxDD ${s2.maxDrawdownPct.toFixed(1)}%${p.best ? '  ★ BEST' : ''}`);
    }
    console.log('bestPoolId  :', cmp.bestPoolId);
    assert(cmp.pools.length === 3, 'compare must return 3 pools');
    assert(cmp.pools.map((p) => p.id).sort().join(',') ===
      ['sol-usdc-orca', 'sol-usdc-orca-2', 'sol-usdc-raydium'].sort().join(','),
      'compare must cover the 3 presets');
    assert(cmp.pools.every((p) => p.dataSource === 'pool-ohlcv'), 'compare pools must use pool OHLCV');
    assert(cmp.bestPoolId === cmp.pools[0].id, 'bestPoolId must be the first (best) pool');
    assert(cmp.pools[0].best === true && cmp.pools.slice(1).every((p) => p.best === false),
      'exactly one pool must be flagged best');
    assert(cmp.pools.every((p, i, a) => i === 0 || p.summary.netReturnPct <= a[i - 1].summary.netReturnPct),
      'compare pools must be ranked best-first by net return');
    // Consistency: the Orca pool in compare must reproduce the single backtest
    // above (same params, same cached series, same simulate()).
    const orca = cmp.pools.find((p) => p.id === 'sol-usdc-orca');
    assert(orca, 'compare must include sol-usdc-orca');
    const eq = (a, b, name) => assert(Math.abs(a - b) < 1e-9,
      `compare Orca ${name} must match single backtest (${a} vs ${b})`);
    eq(orca.summary.netReturnPct, s.netReturnPct, 'netReturnPct');
    eq(orca.summary.netPnl, s.netPnl, 'netPnl');
    eq(orca.summary.feesEarned, s.feesEarned, 'feesEarned');
    eq(orca.summary.impermanentLoss, s.impermanentLoss, 'impermanentLoss');
    eq(orca.summary.hodlReturnPct, s.hodlReturnPct, 'hodlReturnPct');
    eq(orca.summary.timeInRangePct, s.timeInRangePct, 'timeInRangePct');
    eq(orca.summary.maxDrawdownPct, s.maxDrawdownPct, 'maxDrawdownPct');
    eq(orca.summary.share, s.share, 'share');
    for (const p of cmp.pools) {
      assert(Number.isFinite(p.summary.netReturnPct), 'compare netReturnPct must be finite');
      assert(Math.abs(p.summary.netReturnPct) < 300, `compare ${p.id} netReturnPct outside sanity band`);
      assert(p.summary.feesEarned < p.summary.capital * 3, `compare ${p.id} fees implausibly large`);
    }
    console.log('VERIFY: PASS');
    server.kill();
    process.exit(0);
  } catch (err) {
    fail(String(err && err.message ? err.message : err));
  }
})();
