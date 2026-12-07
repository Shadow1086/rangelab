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
    console.log('--- range optimizer (same capital/window) ---');
    for (const o of bt.optimizer) {
      console.log(`  ${o.label.padEnd(18)} net ${o.netReturnPct.toFixed(2)}%  fees $${o.feesEarned.toFixed(2)}  ` +
        `IL $${o.impermanentLoss.toFixed(2)}  in-range ${o.timeInRangePct.toFixed(0)}%`);
    }
    console.log('dataSource  :', bt.dataSource);
    console.log('daily rows  :', bt.daily.length);

    // Sanity assertions (fail loudly instead of silently passing).
    const assert = (cond, msg) => { if (!cond) fail('assertion failed: ' + msg); };
    assert(s.days >= 80, 'expected ~90 days of history');
    assert(Number.isFinite(s.netReturnPct), 'netReturnPct must be finite');
    assert(s.feesEarned >= 0, 'fees must be >= 0');
    assert(bt.optimizer.length === 5, 'optimizer must test 5 ranges');
    assert(bt.daily.length === s.days, 'daily rows must match summary days');
    assert(bt.dataSource === 'pool-ohlcv', 'expected pool OHLCV as the data source');
    // Sanity band: a 90-day LP backtest on this pair must not print fantasy
    // numbers. (The first version of the fee model overstated fee share ~10x
    // and printed +936%; the concentrated-liquidity fix must hold.)
    assert(Math.abs(s.netReturnPct) < 300, `netReturnPct ${s.netReturnPct}% outside sanity band`);
    assert(s.feesEarned < s.capital * 3, 'fees earned implausibly large vs capital');
    console.log('VERIFY: PASS');
    server.kill();
    process.exit(0);
  } catch (err) {
    fail(String(err && err.message ? err.message : err));
  }
})();
