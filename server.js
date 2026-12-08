/**
 * server.js — RangeLab: Solana CLMM LP Planner & Backtester.
 *
 * Zero dependencies: Node 22+ built-ins only (`node server.js`, no npm install).
 * Data: CoinGecko keyless public API + GeckoTerminal keyless onchain API.
 *   - Keyless: ~5 calls/min shared-IP pool (dynamic). The server caches aggressively
 *     (pool snapshot 60s, OHLCV 10 min) and paces upstream calls, so a backtest
 *     costs at most 2 upstream calls on a cold cache and 0 on a warm one.
 *   - Optional key (NEVER committed; env vars only):
 *       COINGECKO_API_KEY=...  COINGECKO_API_TYPE=demo|pro
 *     Demo key -> 30 calls/min via api.coingecko.com (x-cg-demo-api-key).
 *     Pro/Analyst key -> pro-api.coingecko.com (x-cg-pro-api-key).
 *     The free Analyst plan from the Long Tail hackathon works here as a Pro key.
 *   - Local dev with the key stored in Muse's vault (never in env): run the
 *     cg_proxy.py helper from the custom.coingecko connector, then start with
 *       COINGECKO_BASE_URL=http://127.0.0.1:3101/api/v3 node server.js
 *     The proxy attaches a fresh credential per upstream request; the server
 *     itself sends no key. The public repo needs none of this: it runs keyless
 *     or with COINGECKO_API_KEY set directly.
 * No key is required to run or demo the app.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { simulate, optimizeRanges, liquidityForCapital, poolLiquidityFromTvl, poolFeeApr } = require('./clmm');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1';

// ---------------------------------------------------------------------------
// CoinGecko configuration (env only, no keys in code)
// ---------------------------------------------------------------------------
const API_KEY = process.env.COINGECKO_API_KEY || '';
const API_TYPE = (process.env.COINGECKO_API_TYPE || 'demo').toLowerCase();
// Proxy mode: the cg_proxy.py helper adds the stored key per request, so the
// server sends no key itself but still gets Pro limits and the /onchain routes.
const PROXY_BASE = (process.env.COINGECKO_BASE_URL || '').replace(/\/+$/, '');
const KEY_MODE = PROXY_BASE
  ? 'pro'
  : (API_KEY ? (API_TYPE === 'pro' ? 'pro' : 'demo') : 'keyless');

const CG_BASE = PROXY_BASE || (KEY_MODE === 'pro'
  ? 'https://pro-api.coingecko.com/api/v3'
  : 'https://api.coingecko.com/api/v3');
// Onchain (GeckoTerminal) endpoints live on api.geckoterminal.com keyless,
// or under /api/v3/onchain on the CoinGecko hosts when a key is present.
const ONCHAIN_BASE = (API_KEY || PROXY_BASE)
  ? `${CG_BASE}/onchain`
  : 'https://api.geckoterminal.com/api/v2';
const KEY_HEADER = KEY_MODE === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key';

// Min gap between upstream calls per host (ms). Keyless is ~5/min shared-IP;
// 2s pacing + cache keeps us comfortably under it in practice.
const MIN_GAP_MS = (API_KEY || PROXY_BASE) ? 500 : 2000;

// ---------------------------------------------------------------------------
// Tiny cache + paced fetch with 429 retry
// ---------------------------------------------------------------------------
const cache = new Map(); // key -> { at, ttlMs, data }
function cacheGet(key) {
  const e = cache.get(key);
  if (!e) return null;
  if (Date.now() - e.at > e.ttlMs) { cache.delete(key); return null; }
  return e.data;
}
function cacheSet(key, data, ttlMs) { cache.set(key, { at: Date.now(), ttlMs, data }); }

const lastCallAt = new Map(); // host -> timestamp
async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function cgFetch(url, { retries = 3 } = {}) {
  const host = new URL(url).host;
  const gap = Date.now() - (lastCallAt.get(host) || 0);
  if (gap < MIN_GAP_MS) await sleep(MIN_GAP_MS - gap);
  lastCallAt.set(host, Date.now());
  const headers = { Accept: 'application/json' };
  if (API_KEY) headers[KEY_HEADER] = API_KEY;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    if (res.status === 429 && attempt < retries) {
      const wait = Math.min(15000, 2000 * 2 ** attempt);
      await sleep(wait);
      continue;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`CoinGecko ${res.status} for ${url} :: ${text.slice(0, 200)}`);
    }
    return res.json();
  }
  throw new Error('CoinGecko rate-limited after retries');
}

// ---------------------------------------------------------------------------
// Data layer
// ---------------------------------------------------------------------------
const PRESETS = [
  {
    id: 'sol-usdc-orca',
    label: 'SOL / USDC — Orca Whirlpool (top volume)',
    baseMint: 'So11111111111111111111111111111111111111112',
    quoteMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    baseCoingeckoId: 'solana',
    poolAddress: 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE',
    defaultFeeTier: 0.003,
  },
  {
    id: 'sol-usdc-raydium',
    label: 'SOL / USDC — Raydium',
    baseMint: 'So11111111111111111111111111111111111111112',
    quoteMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    baseCoingeckoId: 'solana',
    poolAddress: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
    defaultFeeTier: 0.0025,
  },
  {
    id: 'sol-usdc-orca-2',
    label: 'SOL / USDC — Orca (2nd pool)',
    baseMint: 'So11111111111111111111111111111111111111112',
    quoteMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    baseCoingeckoId: 'solana',
    poolAddress: '3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv',
    defaultFeeTier: 0.003,
  },
];

async function getPoolSnapshot(poolAddress) {
  const key = `pool:${poolAddress}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const d = await cgFetch(`${ONCHAIN_BASE}/networks/solana/pools/${poolAddress}`);
  const a = d.data.attributes;
  const rel = d.data.relationships || {};
  const snap = {
    address: a.address,
    name: a.name,
    dex: (rel.dex && rel.dex.data && rel.dex.data.id) || null,
    baseTokenPriceUsd: parseFloat(a.base_token_price_usd),
    quoteTokenPriceUsd: parseFloat(a.quote_token_price_usd),
    reserveInUsd: parseFloat(a.reserve_in_usd),
    volume24hUsd: a.volume_usd ? parseFloat(a.volume_usd.h24) : null,
    priceChange24hPct: a.price_change_percentage ? parseFloat(a.price_change_percentage.h24) : null,
    poolCreatedAt: a.pool_created_at,
    fdvUsd: a.fdv_usd ? parseFloat(a.fdv_usd) : null,
  };
  cacheSet(key, snap, 60_000);
  return snap;
}

async function getPoolOhlcv(poolAddress, days) {
  const key = `ohlcv:${poolAddress}:${days}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  // Hourly candles (1h timeframe): in-range status, fees and drawdown are
  // judged per hour, not per daily close. One page holds at most 1000
  // candles, so paginate with before_timestamp (the boundary candle is
  // inclusive, hence the dedupe by timestamp). 90 days needs 2,160 candles
  // = 3 pages; 30 days fits in one. Guard caps the loop for very long windows.
  const want = days * 24;
  const byTs = new Map();
  let before = null;
  let guard = 0;
  while (byTs.size < want && guard < 10) {
    guard += 1;
    const qs = `aggregate=1&limit=1000${before ? `&before_timestamp=${before}` : ''}`;
    const d = await cgFetch(
      `${ONCHAIN_BASE}/networks/solana/pools/${poolAddress}/ohlcv/hour?${qs}`,
    );
    const batch = (d.data.attributes.ohlcv_list || [])
      .map((r) => ({ t: r[0], close: r[4], volume: r[5] || 0 }))
      .filter((r) => Number.isFinite(r.close) && r.close > 0);
    if (!batch.length) break;
    for (const r of batch) byTs.set(r.t, r);
    const oldest = Math.min(...batch.map((r) => r.t));
    if (batch.length < 1000) break; // last page
    if (before === oldest) break; // no-progress guard
    before = oldest;
  }
  const rows = [...byTs.values()].sort((a, b) => a.t - b.t);
  const trimmed = rows.length > want ? rows.slice(rows.length - want) : rows;
  cacheSet(key, trimmed, 10 * 60_000);
  return trimmed;
}

async function getMarketChart(coingeckoId, days) {
  const key = `mc:${coingeckoId}:${days}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const d = await cgFetch(
    `${CG_BASE}/coins/${encodeURIComponent(coingeckoId)}/market_chart?vs_currency=usd&days=${days}`,
  );
  const rows = (d.prices || []).map(([ms, price], i) => ({
    t: Math.floor(ms / 1000),
    close: price,
    volume: 0, // market_chart has no per-day pool volume; flagged by caller
  })).filter((r) => Number.isFinite(r.close) && r.close > 0);
  cacheSet(key, rows, 10 * 60_000);
  return rows;
}

async function searchPools(query) {
  const key = `search:${query.toLowerCase()}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const d = await cgFetch(
    `${ONCHAIN_BASE}/search/pools?query=${encodeURIComponent(query)}&network=solana`,
  );
  const out = (d.data || []).slice(0, 10).map((x) => {
    const a = x.attributes;
    return {
      address: a.address,
      name: a.name,
      volume24hUsd: a.volume_usd ? parseFloat(a.volume_usd.h24) : null,
      reserveInUsd: parseFloat(a.reserve_in_usd),
      priceUsd: parseFloat(a.base_token_price_usd),
    };
  });
  cacheSet(key, out, 60_000);
  return out;
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function sendFile(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

function parseQuery(req) {
  return new URL(req.url, `http://${req.headers.host || 'localhost'}`);
}

// Shared query parsing for /api/backtest and /api/compare (same params:
// capital, range, window, fee tier, concentration, share mode).
function readBacktestParams(p) {
  const capital = parseFloat(p.get('capital') || '10000');
  const lowerPct = parseFloat(p.get('lowerPct') || '20');
  const upperPct = parseFloat(p.get('upperPct') || '20');
  const days = Math.min(365, Math.max(7, parseInt(p.get('days') || '90', 10)));
  const feeTier = parseFloat(p.get('feeTier') || '0.0025');
  const concentrationPct = Math.min(90, Math.max(1, parseFloat(p.get('concentrationPct') || '20')));
  const shareMode = p.get('shareMode') || 'auto';
  const sharePct = parseFloat(p.get('sharePct') || '0');
  if (!(capital > 0)) {
    const e = new Error('capital must be > 0'); e.status = 400; throw e;
  }
  if (!(lowerPct > 0 && lowerPct < 95 && upperPct > 0 && upperPct < 500)) {
    const e = new Error('lowerPct/upperPct out of range'); e.status = 400; throw e;
  }
  return { capital, lowerPct, upperPct, days, feeTier, concentrationPct, shareMode, sharePct };
}

// Run one pool's full backtest pipeline: snapshot + hourly OHLCV (or the
// market_chart fallback), share from TVL (or manual), simulate() and — unless
// skipped — the 42-width optimizer. All math lives in clmm.js and is shared
// by /api/backtest and /api/compare, so the two endpoints agree exactly.
async function runBacktestForPool(poolAddress, p, { includeOptimizer = true } = {}) {
  const preset = PRESETS.find((x) => x.poolAddress === poolAddress);

  const snap = await getPoolSnapshot(poolAddress);
  let series = await getPoolOhlcv(poolAddress, p.days);
  let dataSource = 'pool-ohlcv';
  if (series.length < 7) {
    // Fallback: CoinGecko market_chart prices + flat volume from the pool's 24h volume.
    const mc = await getMarketChart((preset && preset.baseCoingeckoId) || 'solana', p.days);
    if (mc.length < 7) {
      const e = new Error('Not enough price history available for this pool');
      e.status = 502;
      throw e;
    }
    const flatVol = (snap.volume24hUsd || 0);
    series = mc.map((r) => ({ ...r, volume: flatVol }));
    dataSource = 'market_chart_fallback';
  }
  // Trim to the requested window (newest `days` days of candles).
  const maxPoints = p.days * 24;
  if (series.length > maxPoints) series = series.slice(series.length - maxPoints);

  const P0 = series[0].close;
  const Pa = P0 * (1 - p.lowerPct / 100);
  const Pb = P0 * (1 + p.upperPct / 100);
  const L = liquidityForCapital(p.capital, P0, Pa, Pb);
  let share;
  let shareNote;
  let poolLiquidity = 0;
  if (p.shareMode === 'manual' && p.sharePct > 0) {
    share = Math.min(1, p.sharePct / 100);
    shareNote = `Manual override: ${p.sharePct}% of in-range liquidity.`;
  } else {
    // Active pool liquidity is estimated from TVL assuming aggregate LPs are
    // concentrated in a +/-concentrationPct% band around the current price.
    // A full-range estimate would overstate fee share ~10x (see clmm.js).
    const Lpool = poolLiquidityFromTvl(snap.reserveInUsd, snap.baseTokenPriceUsd || P0, p.concentrationPct);
    poolLiquidity = Lpool;
    share = Lpool > 0 ? L / (L + Lpool) : 0;
    shareNote = `Auto from pool TVL: your L=${L.toFixed(1)} vs active pool L≈${Lpool.toFixed(0)} ` +
      `(TVL $${Math.round(snap.reserveInUsd || 0).toLocaleString('en-US')}, aggregate LPs assumed ` +
      `concentrated ±${p.concentrationPct}% around the price).`;
  }
  const impliedApr = poolFeeApr(snap.volume24hUsd, p.feeTier, snap.reserveInUsd);

  const { summary, daily } = simulate({
    days: series, capital: p.capital, lowerPa: Pa, upperPb: Pb, feeTier: p.feeTier, share,
    windowDays: p.days,
  });
  // Optimizer: 42 width combinations; in auto mode each width recomputes
  // its own share from its own L vs the pool's active L (see clmm.js).
  // In manual mode the same user-set share applies to every width.
  let optimizer = null;
  let optimizerMeta = null;
  if (includeOptimizer) {
    ({ results: optimizer, meta: optimizerMeta } = optimizeRanges({
      days: series, capital: p.capital, feeTier: p.feeTier, share, poolLiquidity,
    }));
  }
  return {
    pool: snap,
    dataSource,
    params: {
      poolAddress, capital: p.capital, lowerPct: p.lowerPct, upperPct: p.upperPct,
      days: p.days, feeTier: p.feeTier, concentrationPct: p.concentrationPct,
      shareMode: p.shareMode, share, shareNote, impliedPoolFeeApr: impliedApr,
      rangeLower: Pa, rangeUpper: Pb, entryPrice: P0,
    },
    summary,
    optimizer,
    optimizerMeta,
    daily: daily.map((d) => ({
      t: d.t, price: d.price, volume: d.volume, inRange: d.inRange,
      positionValue: d.positionValue, hodlValue: d.hodlValue,
      feesToday: d.feesToday, cumFees: d.cumFees, equity: d.equity,
    })),
    assumptions: [
      'Quote token (USDC/USDT) is treated as $1.',
      'Fees = pool volume in each in-range hour x fee tier x your share of in-range liquidity. ' +
        'This is an ESTIMATE: real fee accrual depends on tick-level volume and the ' +
        'actual active liquidity in your range, which the public API does not expose. ' +
        'Active pool liquidity is estimated from TVL assuming aggregate LPs are ' +
        'concentrated ±' + p.concentrationPct + '% around the price; a full-range estimate ' +
        'would overstate your fee share ~10x. Adjust the concentration or set a manual share.',
      'Implied gross pool fee APR right now: ' + (impliedApr * 100).toFixed(0) +
        '% (24h volume x fee tier x 365 / TVL) — a sanity check on the fee environment.',
      'Price history is hourly (1h pool candles); in-range status, fees and drawdown are judged per hour, not per daily close.',
      'Range optimizer tests 42 width combinations (down 2–60% x up 2–100%) and ' +
        'recomputes your liquidity share for each width from the pool TVL: the same ' +
        'capital buys more liquidity in a narrow range, so it earns a bigger fee ' +
        'share while in range. In manual-share mode the same share is applied to ' +
        'every width.',
      'Fees are assumed collected (not compounded) and added to equity.',
      'Past performance does not predict future returns. Not financial advice.',
    ],
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = parseQuery(req);
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        keyMode: KEY_MODE,
        onchainBase: ONCHAIN_BASE,
        marketBase: CG_BASE,
        cacheEntries: cache.size,
        attribution: 'Data by CoinGecko',
      });
    }

    if (req.method === 'GET' && pathname === '/api/presets') {
      return sendJson(res, 200, { presets: PRESETS });
    }

    if (req.method === 'GET' && pathname === '/api/search') {
      const q = (url.searchParams.get('q') || '').trim();
      if (q.length < 2) return sendJson(res, 400, { error: 'Query ?q= needs at least 2 characters' });
      const results = await searchPools(q);
      return sendJson(res, 200, { results });
    }

    const poolMatch = pathname.match(/^\/api\/pool\/([A-Za-z0-9]+)$/);
    if (req.method === 'GET' && poolMatch) {
      const snap = await getPoolSnapshot(poolMatch[1]);
      return sendJson(res, 200, { pool: snap });
    }

    if (req.method === 'GET' && pathname === '/api/backtest') {
      const poolAddress = (url.searchParams.get('pool') || '').trim();
      if (!poolAddress) return sendJson(res, 400, { error: 'Missing ?pool=<solana pool address>' });
      try {
        const params = readBacktestParams(url.searchParams);
        const result = await runBacktestForPool(poolAddress, params);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, err.status || 500, { error: String(err && err.message ? err.message : err) });
      }
    }

    if (req.method === 'GET' && pathname === '/api/compare') {
      try {
        const params = readBacktestParams(url.searchParams);
        const pools = [];
        // Sequential: keyless pacing is per-host and not concurrency-safe,
        // so one pool at a time keeps upstream calls inside the rate limit.
        for (const preset of PRESETS) {
          const r = await runBacktestForPool(preset.poolAddress, params, { includeOptimizer: false });
          pools.push({
            id: preset.id,
            label: preset.label,
            poolAddress: preset.poolAddress,
            pool: r.pool,
            dataSource: r.dataSource,
            summary: r.summary,
            shareNote: r.params.shareNote,
            impliedPoolFeeApr: r.params.impliedPoolFeeApr,
            best: false,
          });
        }
        pools.sort((a, b) => b.summary.netReturnPct - a.summary.netReturnPct);
        pools[0].best = true;
        return sendJson(res, 200, {
          params: { ...params },
          pools,
          bestPoolId: pools[0].id,
        });
      } catch (err) {
        return sendJson(res, err.status || 500, { error: String(err && err.message ? err.message : err) });
      }
    }

    // Static files.
    if (req.method === 'GET') {
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const filePath = path.join(PUBLIC_DIR, rel);
      if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
      return sendFile(res, filePath);
    }

    res.writeHead(405);
    res.end('Method not allowed');
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: String(err && err.message ? err.message : err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`RangeLab listening on http://${HOST}:${PORT}`);
  console.log(`CoinGecko key mode: ${KEY_MODE} (set COINGECKO_API_KEY to upgrade limits)`);
});
