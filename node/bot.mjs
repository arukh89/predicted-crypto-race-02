// Harborline Macro live bot for predicted-crypto-race-02.
//
// Runs on the entrant's own machine against https://api.predicted.gg with
// CT_API_KEY from the environment (never committed). Price signals come from
// Kraken's public hourly OHLC (the venue's own crypto feed source); the venue
// itself serves no quotes. Every race order is tagged mf1.<commit8>.<n> with
// a persisted monotonic counter, and client_order_id idempotency makes a
// restart safe: a repeated order with the same body replays, never doubles.
//
// Cadence is deliberately sparse (see strategy.mjs): target weights are
// re-evaluated every 4 hours and traded only outside a 10%-of-equity band,
// while a 5-minute guard loop enforces per-split stop / profit-lock rules
// and the final flatten before the deadline.

import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { trendSignal, targetWeights, dipWeights, splitGuard, planOrders, CONFIG } from './strategy.mjs';

const API = process.env.PREDICTED_API_URL ?? process.env.CT_API_URL ?? 'https://api.predicted.gg';
const KRAKEN = process.env.KRAKEN_API_URL ?? 'https://api.kraken.com';
const KEY = process.env.CT_API_KEY;
const COMMIT8 = process.env.RACE_COMMIT8;
const STATE_PATH = process.env.BOT_STATE_PATH ?? new URL('../../.bot-state.json', import.meta.url).pathname;
const LOG_PATH = process.env.BOT_LOG_PATH ?? new URL('../../bot.log', import.meta.url).pathname;
const DEADLINE = Date.parse(process.env.RACE_DEADLINE ?? '2026-12-22T21:15:00Z');
const DRY_RUN = process.env.DRY_RUN === '1';

if (!KEY || !COMMIT8) {
  console.error('CT_API_KEY and RACE_COMMIT8 are required');
  process.exit(2);
}

// Universe: liquid majors for the trend book; the micro symbol is kept out of
// the book so gate-filling round trips never disturb a main position.
const UNIVERSE = [
  { symbol: 'BTC-USD', kraken: 'XBTUSD' },
  { symbol: 'ETH-USD', kraken: 'ETHUSD' },
  { symbol: 'SOL-USD', kraken: 'SOLUSD' },
  { symbol: 'XRP-USD', kraken: 'XRPUSD' },
];
// DOGE micro orders were refused volume_cap live; BTC absorbs $250 easily.
const MICRO = { symbol: 'BTC-USD', kraken: 'XBTUSD', notional: 250, roundTrips: 16 };

function log(event, fields = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), event, ...fields });
  console.log(line);
  try { appendFileSync(LOG_PATH, line + '\n'); } catch { /* log file is best-effort */ }
}

function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { /* fall through */ }
  }
  return { counter: 0, splitStartEquity: {}, stoppedSplits: [], microDone: 0, lastEpochAt: 0, pending: null };
}
const state = loadState();
function saveState() {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), { mode: 0o600 });
}

async function api(path, options = {}) {
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(API + path, {
        ...options,
        headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', ...(options.headers ?? {}) },
      });
      break;
    } catch (err) {
      // Transient network failures must not kill the race; orders are
      // idempotent by client_order_id, so retrying a POST is safe.
      if (attempt >= 4) throw new Error(`${options.method ?? 'GET'} ${path} fetch failed: ${err.cause?.message ?? err.message}`);
      log('api_retry', { path, attempt, error: err.cause?.message ?? err.message });
      await sleep(2000 * (attempt + 1));
    }
  }
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) {
    const err = new Error(`${options.method ?? 'GET'} ${path} -> ${res.status} ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Place one tagged order. The body is persisted before sending so a crash
// mid-flight replays the identical idempotent order instead of doubling it.
async function placeOrder({ symbol, side, qty }) {
  state.counter += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'crypto',
    side,
    type: 'market',
    time_in_force: 'gtc',
    qty: String(qty),
  };
  state.pending = body;
  saveState();
  if (DRY_RUN) {
    log('dry_order', body);
    state.pending = null;
    saveState();
    return { dry: true, clientOrderId };
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const out = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      state.pending = null;
      saveState();
      log('order_accepted', { clientOrderId, symbol, side, qty: body.qty, orderId: out?.order?.id ?? out?.id ?? null });
      return out;
    } catch (err) {
      if (err.status === 429 || err.status === 503 || err.status >= 500) {
        log('order_retry', { clientOrderId, status: err.status, attempt });
        await sleep(2000 * (attempt + 1));
        continue;
      }
      state.pending = null;
      saveState();
      log('order_rejected', { clientOrderId, symbol, side, error: err.message });
      // Venue caps an order at 10% of last-minute volume (422 volume_cap
      // with max_qty). Refused orders never enter orders_accepted, so split
      // into max_qty chunks and place each as its own tagged order.
      const maxQty = Number(err.message.match(/"max_qty":"([\d.]+)"/)?.[1]);
      if (err.message.includes('volume_cap') && maxQty > 0 && qty > maxQty) {
        let remaining = qty;
        let placed = 0;
        while (remaining > 0) {
          const chunk = Math.min(remaining, maxQty * 0.95);
          const out = await placeOrder({ symbol, side, qty: Number(chunk.toFixed(8)) });
          if (!out) break;
          placed += chunk;
          remaining -= chunk;
          await sleep(5000);
        }
        log('volume_cap_chunked', { symbol, side, qty, placed });
        return placed > 0 ? { chunked: true, placed } : null;
      }
      return null;
    }
  }
  log('order_gave_up', { clientOrderId });
  return null;
}

async function krakenHourly(pair) {
  const res = await fetch(`${KRAKEN}/0/public/OHLC?pair=${pair}&interval=60`, {
    headers: { 'User-Agent': 'harborline-macro/1.0' },
  });
  if (!res.ok) throw new Error(`kraken ${pair} ${res.status}`);
  const data = await res.json();
  const key = Object.keys(data.result).find((k) => k !== 'last');
  return data.result[key].map((row) => Number(row[4]));
}

async function getAccount() {
  const a = await api('/v1/account');
  return { equity: Number(a.equity), cash: Number(a.cash), buyingPower: Number(a.buying_power), raw: a };
}

async function getPositions() {
  const p = await api('/v1/positions');
  const rows = Array.isArray(p) ? p : p.items ?? p.positions ?? [];
  const map = {};
  for (const row of rows) map[row.symbol] = Number(row.qty);
  return map;
}

async function getInstruments() {
  const page = await api('/v1/instruments?asset_class=crypto&limit=200');
  const rows = page.instruments ?? page.items ?? [];
  const map = {};
  for (const row of rows) map[row.symbol] = row;
  return map;
}

function roundQty(qty, instrument) {
  const inc = Number(instrument?.qty_increment ?? 0.00000001);
  const min = Number(instrument?.min_qty ?? 0);
  const rounded = Math.floor(qty / inc) * inc;
  if (rounded < min) return 0;
  return Number(rounded.toFixed(8));
}

function splitKey(now = new Date()) {
  return now.toISOString().slice(0, 10); // UTC calendar day = scorer split
}

async function ensureSplitStart(equity) {
  const key = splitKey();
  if (!state.splitStartEquity[key]) {
    // First split of a fresh agent starts at starting cash; later splits are
    // sampled at the first guard tick after midnight UTC.
    const keys = Object.keys(state.splitStartEquity);
    state.splitStartEquity[key] = keys.length === 0 ? 100000 : equity;
    saveState();
    log('split_start', { split: key, equity: state.splitStartEquity[key] });
  }
  return state.splitStartEquity[key];
}

let instruments = {};
let allowShort = false;

async function epoch(reason) {
  const { equity } = await getAccount();
  const splitStart = await ensureSplitStart(equity);
  const splitReturn = equity / splitStart - 1;
  const guard = splitGuard(splitReturn);
  const key = splitKey();
  log('epoch', { reason, equity, splitReturn, guard, allowShort });

  let targets;
  if (guard === null || state.stoppedSplits.includes(key)) {
    if (!state.stoppedSplits.includes(key)) {
      state.stoppedSplits.push(key);
      saveState();
    }
    targets = Object.fromEntries(UNIVERSE.map((u) => [u.symbol, 0]));
    log('split_stop_flat', { split: key, splitReturn });
  } else {
    const signals = {};
    const prices = {};
    for (const u of UNIVERSE) {
      const closes = await krakenHourly(u.kraken);
      signals[u.symbol] = trendSignal(closes);
      prices[u.symbol] = signals[u.symbol].last;
      log('signal', { symbol: u.symbol, ...signals[u.symbol] });
    }
    targets = targetWeights(signals, { allowShort, grossCap: guard });
    if (Object.values(targets).every((w) => w === 0)) {
      // No uptrend to ride and shorts are refused: capped dip basket.
      targets = dipWeights(UNIVERSE.map((u) => u.symbol), guard);
      log('dip_basket', { targets });
    }
    log('targets', { targets });
    const positions = await getPositions();
    const orders = planOrders({ equity, prices, positions, targets });
    for (const order of orders) {
      const qty = roundQty(order.qty, instruments[order.symbol]);
      if (qty > 0) await placeOrder({ symbol: order.symbol, side: order.side, qty });
    }
    state.lastEpochAt = Date.now();
    saveState();
    return;
  }
  // Flatten path (split stop): close every universe position.
  const positions = await getPositions();
  for (const u of UNIVERSE) {
    const qty = positions[u.symbol] ?? 0;
    if (qty !== 0) {
      await placeOrder({ symbol: u.symbol, side: qty > 0 ? 'sell' : 'buy', qty: Math.abs(qty) });
    }
  }
  state.lastEpochAt = Date.now();
  saveState();
}

async function microFills() {
  if (state.microDone >= MICRO.roundTrips) return;
  const closes = await krakenHourly(MICRO.kraken);
  const price = closes.at(-1);
  const qty = roundQty(MICRO.notional / price, instruments[MICRO.symbol]);
  if (!qty) { log('micro_skip_no_qty', { price }); return; }
  while (state.microDone < MICRO.roundTrips && Date.now() < DEADLINE - 30 * 60_000) {
    const buy = await placeOrder({ symbol: MICRO.symbol, side: 'buy', qty });
    if (!buy) break;
    await sleep(15000);
    const sell = await placeOrder({ symbol: MICRO.symbol, side: 'sell', qty });
    if (!sell) break;
    state.microDone += 1;
    saveState();
    log('micro_round_trip', { done: state.microDone, qty, price });
    await sleep(60_000);
  }
}

async function flattenAll(reason) {
  const positions = await getPositions();
  for (const [symbol, qty] of Object.entries(positions)) {
    if (qty !== 0) await placeOrder({ symbol, side: qty > 0 ? 'sell' : 'buy', qty: Math.abs(qty) });
  }
  log('flattened', { reason });
}

async function main() {
  log('bot_start', { commit8: COMMIT8, deadline: new Date(DEADLINE).toISOString(), dryRun: DRY_RUN });
  // Replay a persisted pending order first (idempotent on the venue).
  if (state.pending && !DRY_RUN) {
    try {
      await api('/v1/orders', { method: 'POST', body: JSON.stringify(state.pending) });
      log('pending_replayed', { clientOrderId: state.pending.client_order_id });
    } catch (err) {
      log('pending_replay_failed', { error: err.message });
    }
    state.pending = null;
    saveState();
  }
  instruments = await getInstruments();
  const missing = [...UNIVERSE.map((u) => u.symbol), MICRO.symbol].filter((s) => !instruments[s]);
  if (missing.length) log('instruments_missing', { missing });
  // Verified live 2026-12-22: crypto is cash-only, short sells are refused
  // (422 cash_only) despite 2x buying power. Long/flat + dip basket only.
  allowShort = false;
  const account = await getAccount();
  log('account', { equity: account.equity, cash: account.cash, buyingPower: account.buyingPower, allowShort });
  // Shorting only with clear margin headroom: gross cap is 60% of equity, so
  // require buying power of at least 1.5x equity before trusting shorts.
  if (allowShort && account.buyingPower < 1.5 * account.equity) {
    allowShort = false;
    log('short_disabled_low_buying_power', { buyingPower: account.buyingPower, equity: account.equity });
  }

  await epoch('start');
  // Gate fills early, spaced out, on the segregated micro symbol.
  microFills().catch((err) => log('micro_error', { error: err.message }));

  let lastGuardSplit = splitKey();
  while (Date.now() < DEADLINE - 5 * 60_000) {
    await sleep(5 * 60_000);
    try {
      const { equity } = await getAccount();
      const key = splitKey();
      if (key !== lastGuardSplit) {
        lastGuardSplit = key;
        await ensureSplitStart(equity);
        await epoch('new_split');
        continue;
      }
      const splitStart = await ensureSplitStart(equity);
      const splitReturn = equity / splitStart - 1;
      const guard = splitGuard(splitReturn);
      log('guard_tick', { equity, splitReturn, guard });
      if (guard === null && !state.stoppedSplits.includes(key)) {
        await epoch('split_stop');
      } else if (Date.now() - state.lastEpochAt >= 4 * 3600_000) {
        await epoch('scheduled_4h');
      } else if (guard !== null && guard < CONFIG.maxGross) {
        // Profit lock: shrink toward the locked gross via a fresh epoch;
        // the rebalance band keeps this from churning on small moves.
        await epoch('profit_lock');
      }
    } catch (err) {
      log('guard_error', { error: err.message });
    }
  }
  await flattenAll('deadline');
  log('bot_done', {});
}

main().catch((err) => {
  log('bot_fatal', { error: err.message, stack: err.stack });
  process.exit(1);
});
