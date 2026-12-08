# RangeLab — Solana CLMM LP Planner & Backtester

**Long Tail hackathon (CoinGecko API × Superteam), Trading & Financial Markets track.**

Pick a real Solana liquidity pool, set a price range and capital, and see what that
concentrated-liquidity position *would have* earned over the last 30/90/180 days —
fees vs impermanent loss vs simply holding — plus a range optimizer that sweeps
42 width combinations on the same history and ranks them by net return.

## Quick start (no install, no key, no signup)

```bash
node server.js          # Node >= 22, zero dependencies
# open http://127.0.0.1:3000
```

Verify the whole path against live CoinGecko data:

```bash
node verify.js          # starts the server, runs a 90-day Orca SOL/USDC backtest, exits 0 on pass
# or: npm run verify
```

## What it does

1. **Pool picker** — three verified SOL/USDC presets (Orca, Raydium), a pool search
   (GeckoTerminal `search/pools`), or any Solana pool address.
2. **Live pool snapshot** — price, TVL, 24h volume, DEX, creation date.
3. **Backtest** — real hourly price + volume from the pool's own OHLCV
   (`/networks/solana/pools/{address}/ohlcv/hour`, paginated), simulated with exact CLMM math
   (Uniswap v3 / Orca Whirlpool formulas). Outputs: net return, fees earned
   (estimate), impermanent loss vs HODL, time in range, max drawdown, equity curve.
4. **Range optimizer** — same capital and window, 42 width combinations
   (down 2–60% × up 2–100%, including asymmetric ranges), ranked by net return.
   Each width recomputes your liquidity share from its own L vs the pool's active
   L: the same capital buys more liquidity in a narrow range, so it earns a bigger
   fee share while in range. The table shows the best 8 with a toggle for all 42,
   plus the best/worst summary. On the verified Orca SOL/USDC 90-day window the
   best was a ±2% range at +171.7% net, and even the worst of the
   42 widths returned +8.7%.
5. **Pool comparison** — one click runs the same capital, range, window and fee
   tier on all three presets and ranks them side by side (net return, net P&L,
   fees, IL, HODL return, time in range, max drawdown), flagging the best pool.
   Same `simulate()` math as the single backtest, so each pool's numbers match
   its own backtest exactly. API: `GET /api/compare` (same params as
   `/api/backtest`, without `pool`).

## Data & API keys

| Mode | How | Limits |
|---|---|---|
| **Keyless (default)** | nothing to configure | ~5 calls/min shared-IP pool; server caches (snapshot 60s, OHLCV 10 min) and paces calls, so a backtest costs ≤ 2 upstream calls cold, 0 warm |
| Demo key (free) | `COINGECKO_API_KEY=...` (+ `COINGECKO_API_TYPE=demo`) | 30 calls/min, 10,000/month (free signup at coingecko.com) |
| Pro / Analyst key | `COINGECKO_API_KEY=...` + `COINGECKO_API_TYPE=pro` | Analyst 500 calls/min — the free Analyst plan from this hackathon works here |

Keys come **only** from environment variables. No key is stored in the repo, and the
app runs fully keyless. The demo video / judges need no signup.

Local dev with the hackathon Analyst key held in Muse's vault (key never in env):
the `custom.coingecko` connector ships a proxy that attaches the stored key per
request. Start it, then point the server at it —

```bash
python3 ~/workspace/custom-connectors/custom.coingecko/bin/cg_proxy.py 3101
COINGECKO_BASE_URL=http://127.0.0.1:3101/api/v3 node server.js
```

Verified 2026-12-07: the key answers on the Pro host, and a backtest through the
proxy reproduces the keyless verified numbers (Orca SOL/USDC, $10k, ±20%, 90d:
net +61.9%, fees ≈ $9,680, HODL −17.6%).

Endpoints used (all verified live, 2026-12-07, no key):
- `GET /api/v3/ping`, `/coins/{id}/market_chart` (fallback price source),
  `/coins/{id}/ohlc`
- `GET /api/v2/networks/solana/pools/{address}` (snapshot: price, TVL, volume),
  `/networks/solana/pools/{address}/ohlcv/hour` (price + volume history, hourly),
  `/search/pools?query=…&network=solana`, `/networks/solana/tokens/{address}?include=top_pools`

## Assumptions — read before trusting the numbers

- Quote token (USDC/USDT) is treated as $1.
- **Fees are an estimate:** `fee_day = pool volume × fee tier × your share of
  in-range liquidity`. Real accrual depends on tick-level volume and the actual
  active liquidity in your range, which the public API does not expose.
- Active pool liquidity is estimated from TVL assuming aggregate LPs concentrate
  ±20% around the price (adjustable; a full-range estimate would overstate your
  fee share ~10× — see `clmm.js:poolLiquidityFromTvl`). You can also set a manual
  share %. The UI shows the implied gross pool fee APR as a sanity check.
- In-range status is judged on the daily close. Fees are assumed collected, not
  compounded. Fee tier is a user input — the public pool API does not expose it.
- Past performance does not predict future returns. Not financial advice.

## Judging criteria — how this maps

- **Usefulness:** LP range-picking is the decision every Solana LP gets wrong most;
  the tool answers "which range, and what would it have earned" in one screen,
  and the pool comparison answers the follow-up "which pool" on the same inputs.
- **CoinGecko data at work:** every number comes from CoinGecko — pool snapshot,
  pool OHLCV (price + volume), market_chart fallback. No invented data.
- **Execution:** zero-dependency Node app; `node server.js` and it runs; README
  verification steps above; judges need no key or signup.
- **Solana integration:** live Orca/Raydium pool addresses and DEX data; the whole
  simulation is built on Solana CLMM mechanics.
- **Design and demo:** single-page UI, equity chart, optimizer table, explicit
  assumptions panel. Track lens (numbers correct, risk handled, no profit claims):
  IL, drawdown and time-in-range are first-class outputs; fees are labelled
  estimates and the model shows its working.

## Files

```
server.js            zero-dep HTTP server + CoinGecko clients + /api/* routes
clmm.js              pure CLMM math + backtest engine + range optimizer
verify.js            end-to-end smoke test vs live data (exit 0 = pass)
public/index.html    UI
public/app.js        front-end logic + canvas equity chart
public/style.css     styling
package.json         metadata + npm scripts (no dependencies)
```

## License

MIT. Data by [CoinGecko](https://www.coingecko.com/).
