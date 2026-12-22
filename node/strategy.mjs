// Harborline Macro — pure strategy math for predicted-crypto-race-02.
//
// Design, from measured prep backtests (71 rolling 24h windows, fee+slippage
// 12 bps/fill): churn is the dominant cost. Momentum/mean-reversion churn had
// median MPPM(gamma=10) between -1.6 and -16.1; a low-churn trend book that
// decides exposure a few times per split and otherwise holds was the least
// bad long/flat family and the best family when shorting is available.
// So this bot trades rarely, sizes by trend strength over volatility, caps
// gross exposure far from any liquidation, and protects each UTC split:
// gamma=10 punishes one negative split far more than it rewards a big one.

export const CONFIG = {
  // Decision epochs are sparse on purpose: re-evaluate targets every 4 hours,
  // trade only when a target moves by more than the band below.
  rebalanceBand: 0.10, // fraction of equity; smaller moves are fee churn
  maxGross: 0.60, // total |weight| cap, fraction of equity
  maxPerAsset: 0.35,
  // Per-split equity guards (split return vs split-start equity). Thresholds
  // are tight because the paid cutoff is tiny (rank 25 sat at +0.004% total
  // return early on 2026-12-22): locking a +0.25% split beats chasing more.
  splitStop: -0.005, // flatten and stay flat for the rest of the split
  profitLock1: 0.0025, // above this, cut gross to lockGross1
  lockGross1: 0.15,
  profitLock2: 0.005, // above this, cut gross to lockGross2
  lockGross2: 0.05,
  // Crypto on the venue is cash-only (short sells refused, verified live),
  // so a uniform downtrend cannot be shorted. Flat guarantees MPPM < 0 after
  // fees and no paid place; a capped dip basket keeps convex upside with
  // the split stop bounding the loss.
  dipGross: 0.40,
  // A signal must clear this strength (trend gap / daily vol) to take risk.
  minStrength: 0.15,
};

export function ema(values, period) {
  if (!values.length) return NaN;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

export function stdev(values) {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const varSum = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return Math.sqrt(varSum);
}

// One asset's trend read from hourly closes (oldest first).
// Returns direction (+1/-1/0), strength (EMA gap scaled by daily vol) and
// the 24h return, so sizing can prefer strong, calm trends.
export function trendSignal(hourlyCloses) {
  const c = hourlyCloses.filter((x) => Number.isFinite(x) && x > 0);
  if (c.length < 100) return { direction: 0, strength: 0, ret24: 0, vol24: 0, last: c.at(-1) ?? NaN };
  const fast = ema(c, 24);
  const slow = ema(c, 96);
  const gap = fast / slow - 1;
  const hourlyRets = [];
  for (let i = c.length - 24; i < c.length; i++) hourlyRets.push(c[i] / c[i - 1] - 1);
  const vol24 = Math.max(stdev(hourlyRets) * Math.sqrt(24), 0.002);
  const ret24 = c.at(-1) / c.at(-25) - 1;
  // Require the EMA gap and the 24h move to agree; disagreement = chop, flat.
  const direction = gap > 0 && ret24 > 0 ? 1 : gap < 0 && ret24 < 0 ? -1 : 0;
  const strength = Math.abs(gap) / vol24;
  return { direction, strength, ret24, vol24, last: c.at(-1), gap };
}

// Target weights (signed fraction of equity) from per-symbol signals.
// allowShort=false collapses negative trends to flat (long/flat book).
// grossCap lets the split guards shrink the whole book without re-signalling.
export function targetWeights(signals, { allowShort = false, grossCap = CONFIG.maxGross } = {}) {
  const raw = {};
  let total = 0;
  for (const [symbol, s] of Object.entries(signals)) {
    let w = 0;
    if (s.direction !== 0 && s.strength >= CONFIG.minStrength) {
      const dir = s.direction > 0 ? 1 : allowShort ? -1 : 0;
      // Strength saturates: beyond ~1.2 the extra conviction is mostly noise.
      w = dir * Math.min(s.strength, 1.2);
    }
    raw[symbol] = w;
    total += Math.abs(w);
  }
  const weights = {};
  if (total === 0) {
    for (const symbol of Object.keys(signals)) weights[symbol] = 0;
    return weights;
  }
  const scale = Math.min(grossCap, CONFIG.maxGross) / total;
  for (const [symbol, w] of Object.entries(raw)) {
    const scaled = w * scale;
    weights[symbol] = Math.max(-CONFIG.maxPerAsset, Math.min(CONFIG.maxPerAsset, scaled));
  }
  return weights;
}

// Dip-basket targets when no asset trends up: equal weight across the
// universe at dipGross total, scaled down by any profit-lock gross cap.
export function dipWeights(symbols, grossCap = CONFIG.maxGross) {
  const gross = Math.min(CONFIG.dipGross, grossCap);
  const weights = {};
  for (const symbol of symbols) weights[symbol] = gross / symbols.length;
  return weights;
}

// Gross cap implied by the current split return; null means "stop: flat".
export function splitGuard(splitReturn) {
  if (splitReturn <= CONFIG.splitStop) return null;
  if (splitReturn >= CONFIG.profitLock2) return CONFIG.lockGross2;
  if (splitReturn >= CONFIG.profitLock1) return CONFIG.lockGross1;
  return CONFIG.maxGross;
}

// Annualized MPPM(gamma=10) over split returns, rf = 0. Mirrors the scorer
// formula in the brief so local projections use the official math.
export function mppmGamma10(splitReturns) {
  const gamma = 10;
  const mean = splitReturns.reduce((a, r) => a + Math.pow(1 + r, 1 - gamma), 0) / splitReturns.length;
  return (365 / (1 - gamma)) * Math.log(mean);
}

// Orders needed to move current signed notionals to target weights.
// Skips moves inside the rebalance band (fee churn) unless flattening.
export function planOrders({ equity, prices, positions, targets, band = CONFIG.rebalanceBand }) {
  const orders = [];
  for (const [symbol, weight] of Object.entries(targets)) {
    const price = prices[symbol];
    if (!Number.isFinite(price) || price <= 0) continue;
    const currentQty = positions[symbol] ?? 0;
    const targetQty = (weight * equity) / price;
    const deltaQty = targetQty - currentQty;
    const deltaNotional = Math.abs(deltaQty * price);
    const flattening = weight === 0 && currentQty !== 0;
    if (!flattening && deltaNotional < band * equity) continue;
    if (deltaNotional < 50) continue; // dust: fee would dominate
    orders.push({
      symbol,
      side: deltaQty > 0 ? 'buy' : 'sell',
      qty: Math.abs(deltaQty),
      notional: deltaNotional,
      targetWeight: weight,
    });
  }
  return orders;
}
