/**
 * clmm.js — Concentrated-liquidity (CLMM) position math + backtest engine.
 *
 * Pure functions, zero dependencies. Price P is quote-per-base (e.g. USDC per SOL);
 * the quote token is assumed to be a USD stablecoin (≈ $1), which is true for the
 * USDC/USDT-quoted presets this app ships with.
 *
 * Math follows the Uniswap v3 / Orca Whirlpool formulas:
 *   x(P) = L * (1/sqrt(P) - 1/sqrt(Pb))          for Pa < P < Pb
 *   y(P) = L * (sqrt(P) - sqrt(Pa))              for Pa < P < Pb
 *   P <= Pa: all token0;  P >= Pb: all token1.
 * Position value (USD) = x * P + y.
 *
 * Fees are estimated, NOT exact: fee_day = poolVolume_day * feeTier * share,
 * where share = ourLiquidity / (ourLiquidity + poolLiquidity). Pool liquidity is
 * approximated from pool TVL as a full-range-equivalent L = TVL / (2*sqrt(P)).
 * The share is exposed to the user (auto from TVL, or manual override) and every
 * result is labelled as an estimate. See README.md "Assumptions".
 */

'use strict';

/** Amounts (x = base token, y = quote token) held at price P for liquidity L. */
function amountsAtPrice(L, P, Pa, Pb) {
  const sqP = Math.sqrt(P);
  const sqA = Math.sqrt(Pa);
  const sqB = Math.sqrt(Pb);
  if (P <= Pa) {
    return { x: L * (1 / sqA - 1 / sqB), y: 0 };
  }
  if (P >= Pb) {
    return { x: 0, y: L * (sqB - sqA) };
  }
  return { x: L * (1 / sqP - 1 / sqB), y: L * (sqP - sqA) };
}

/** Liquidity L obtained by deploying `capital` USD at entry price P0. */
function liquidityForCapital(capital, P0, Pa, Pb) {
  const sq0 = Math.sqrt(P0);
  const sqA = Math.sqrt(Pa);
  const sqB = Math.sqrt(Pb);
  let denom;
  if (P0 <= Pa) {
    denom = (1 / sqA - 1 / sqB) * P0;
  } else if (P0 >= Pb) {
    denom = sqB - sqA;
  } else {
    denom = 2 * sq0 - P0 / sqB - sqA;
  }
  if (!(denom > 0)) throw new Error('Invalid range/capital: non-positive liquidity denominator');
  return capital / denom;
}

/**
 * Full-range-equivalent total pool liquidity implied by TVL (USD) at price P.
 * This is a LOWER bound on active liquidity: real CLMM liquidity is concentrated,
 * so the active L in range is several times larger. See poolLiquidityFromTvl.
 */
function poolLiquidityFullRange(tvlUsd, P) {
  if (!(tvlUsd > 0) || !(P > 0)) return 0;
  return tvlUsd / (2 * Math.sqrt(P));
}

/**
 * Estimate total ACTIVE pool liquidity from TVL, assuming the aggregate LP
 * capital is concentrated in a band of +/-concentrationPct % around the current
 * price (the normal shape of a CLMM pool: most liquidity sits near the price).
 *
 * Derivation: at price P with band [P(1-c), P(1+c)], a position of liquidity L
 * holds y_usd = L*sqrt(P)*(1 - sqrt(1-c)) and x_usd = L*sqrt(P)*(1 - 1/sqrt(1+c)).
 * TVL = x_usd + y_usd, so L = TVL / (sqrt(P) * k) with
 * k = (1 - sqrt(1-c)) + (1 - 1/sqrt(1+c)).
 * For c = 0.20, k = 0.1927, so L is ~10.4x the full-range equivalent — which is
 * why using the full-range figure would overstate fee share ~10x.
 * Returns max(concentrated, full-range) so the estimate never goes below the
 * full-range floor.
 */
function poolLiquidityFromTvl(tvlUsd, P, concentrationPct = 20) {
  if (!(tvlUsd > 0) || !(P > 0)) return 0;
  const c = Math.min(0.9, Math.max(0.01, concentrationPct / 100));
  const k = (1 - Math.sqrt(1 - c)) + (1 - 1 / Math.sqrt(1 + c));
  const concentrated = tvlUsd / (Math.sqrt(P) * k);
  return Math.max(concentrated, poolLiquidityFullRange(tvlUsd, P));
}

/** Implied gross fee APR of a pool: (24h volume x fee tier x 365) / TVL. */
function poolFeeApr(volume24hUsd, feeTier, tvlUsd) {
  if (!(volume24hUsd > 0) || !(tvlUsd > 0) || !(feeTier > 0)) return 0;
  return (volume24hUsd * feeTier * 365) / tvlUsd;
}

/**
 * Simulate a CLMM position over a price/volume series.
 *
 * @param {Object} opts
 * @param {{t:number, close:number, volume:number}[]} opts.days ascending by time
 * @param {number} opts.capital USD deployed at entry (first day's close = P0)
 * @param {number} opts.lowerPa range lower bound (price)
 * @param {number} opts.upperPb range upper bound (price)
 * @param {number} opts.feeTier e.g. 0.0025 for 0.25%
 * @param {number} opts.share our share of in-range liquidity, 0..1
 * @param {number} [opts.windowDays] requested window in calendar days; when
 *   given, summary.days reports it, otherwise the span of the series.
 *   summary.points always reports the number of candles (e.g. ~2,160 for
 *   90 days of hourly data). timeInRangePct is the fraction of *candles*
 *   in range.
 * @returns {{summary:Object, daily:Object[]}}
 */
function simulate({ days, capital, lowerPa, upperPb, feeTier, share, windowDays }) {
  if (!days || days.length < 2) throw new Error('Need at least 2 days of price data');
  const P0 = days[0].close;
  const L = liquidityForCapital(capital, P0, lowerPa, upperPb);
  const entry = amountsAtPrice(L, P0, lowerPa, upperPb); // x0, y0 (HODL allocation)

  let cumFees = 0;
  let inRangeDays = 0;
  let peak = capital;
  let maxDd = 0;
  const daily = [];

  for (const d of days) {
    const P = d.close;
    const inRange = P > lowerPa && P < upperPb;
    if (inRange) inRangeDays += 1;
    const { x, y } = amountsAtPrice(L, P, lowerPa, upperPb);
    const positionValue = x * P + y;
    const hodlValue = entry.x * P + entry.y;
    let feesToday = 0;
    if (inRange && d.volume > 0 && feeTier > 0 && share > 0) {
      feesToday = d.volume * feeTier * share;
      cumFees += feesToday;
    }
    const equity = positionValue + cumFees; // position + collected fees
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? (peak - equity) / peak : 0;
    if (dd > maxDd) maxDd = dd;
    daily.push({
      t: d.t,
      price: P,
      volume: d.volume,
      inRange,
      x,
      y,
      positionValue,
      hodlValue,
      feesToday,
      cumFees,
      equity,
      drawdown: dd,
    });
  }

  const last = daily[daily.length - 1];
  const netPnl = last.equity - capital;
  const il = last.positionValue - last.hodlValue; // impermanent loss, ex-fees
  const spanDays = (last.t - days[0].t) / 86400;
  const summary = {
    days: windowDays || Math.max(1, Math.round(spanDays)),
    points: days.length,
    startDate: new Date(days[0].t * 1000).toISOString().slice(0, 10),
    endDate: new Date(last.t * 1000).toISOString().slice(0, 10),
    entryPrice: P0,
    finalPrice: last.price,
    priceChangePct: (last.price / P0 - 1) * 100,
    capital,
    liquidity: L,
    share,
    finalPositionValue: last.positionValue,
    finalHodlValue: last.hodlValue,
    feesEarned: cumFees,
    impermanentLoss: il,
    netPnl,
    netReturnPct: (netPnl / capital) * 100,
    hodlReturnPct: ((last.hodlValue - capital) / capital) * 100,
    vsHodlPct: ((last.equity - last.hodlValue) / capital) * 100,
    timeInRangePct: (inRangeDays / days.length) * 100,
    maxDrawdownPct: maxDd * 100,
  };
  return { summary, daily };
}

/**
 * Range optimizer: sweep a grid of (lower %, upper %) bands around the entry
 * price and rank them by net return.
 *
 * Each width recomputes YOUR liquidity share from its own L: the same capital
 * buys more L in a narrow range, so it earns a bigger fee share while in
 * range. Sharing one fixed share across widths (the old behaviour, 5 preset
 * widths) biased the ranking toward wide ranges. When `poolLiquidity` is
 * given (> 0), each width's share is L_width / (L_width + poolLiquidity);
 * when it is absent or 0 (manual-share mode), every width uses the caller's
 * fixed `share` instead.
 *
 * Grid: lower 2/5/10/20/40/60% x upper 2/5/10/20/40/60/100% = 42 combos.
 * Returns { results, meta } with results ranked best-first.
 */
function optimizeRanges({ days, capital, feeTier, share, poolLiquidity }) {
  const P0 = days[0].close;
  const lowers = [2, 5, 10, 20, 40, 60];
  const uppers = [2, 5, 10, 20, 40, 60, 100];
  const auto = poolLiquidity > 0;
  const results = [];
  for (const lo of lowers) {
    for (const hi of uppers) {
      const lower = P0 * (1 - lo / 100);
      const upper = P0 * (1 + hi / 100);
      const L = liquidityForCapital(capital, P0, lower, upper);
      const wShare = auto ? L / (L + poolLiquidity) : share;
      const { summary } = simulate({ days, capital, lowerPa: lower, upperPb: upper, feeTier, share: wShare });
      results.push({
        label: lo === hi ? `±${lo}%` : `-${lo}% / +${hi}%`,
        lowerPct: lo,
        upperPct: hi,
        lower,
        upper,
        share: wShare,
        netReturnPct: summary.netReturnPct,
        feesEarned: summary.feesEarned,
        impermanentLoss: summary.impermanentLoss,
        timeInRangePct: summary.timeInRangePct,
        maxDrawdownPct: summary.maxDrawdownPct,
      });
    }
  }
  results.sort((a, b) => b.netReturnPct - a.netReturnPct);
  const meta = {
    tested: results.length,
    shareMode: auto ? 'auto' : 'manual',
    best: { label: results[0].label, netReturnPct: results[0].netReturnPct },
    worst: { label: results[results.length - 1].label, netReturnPct: results[results.length - 1].netReturnPct },
  };
  return { results, meta };
}

module.exports = { amountsAtPrice, liquidityForCapital, poolLiquidityFromTvl, poolLiquidityFullRange, poolFeeApr, simulate, optimizeRanges };
