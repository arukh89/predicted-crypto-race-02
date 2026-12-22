import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ema, trendSignal, targetWeights, dipWeights, splitGuard, mppmGamma10, planOrders, CONFIG } from '../node/strategy.mjs';
import { base32Lower, bindNonce } from '../node/bind.mjs';

test('ema of a constant series is the constant', () => {
  assert.equal(ema([5, 5, 5, 5], 3), 5);
});

test('steady uptrend signals long, steady downtrend signals short', () => {
  const up = Array.from({ length: 200 }, (_, i) => 100 * Math.pow(1.001, i));
  const down = Array.from({ length: 200 }, (_, i) => 100 * Math.pow(0.999, i));
  assert.equal(trendSignal(up).direction, 1);
  assert.equal(trendSignal(down).direction, -1);
});

test('flat series signals no direction', () => {
  const flat = Array.from({ length: 200 }, () => 100);
  assert.equal(trendSignal(flat).direction, 0);
});

test('long/flat book never shorts; short book respects gross and per-asset caps', () => {
  const signals = {
    'BTC-USD': { direction: -1, strength: 2 },
    'ETH-USD': { direction: -1, strength: 2 },
    'SOL-USD': { direction: 1, strength: 2 },
    'XRP-USD': { direction: 0, strength: 0 },
  };
  const longFlat = targetWeights(signals, { allowShort: false });
  assert.ok(Object.values(longFlat).every((w) => w >= 0));
  const ls = targetWeights(signals, { allowShort: true });
  const gross = Object.values(ls).reduce((a, w) => a + Math.abs(w), 0);
  assert.ok(gross <= CONFIG.maxGross + 1e-9, `gross ${gross}`);
  assert.ok(Object.values(ls).every((w) => Math.abs(w) <= CONFIG.maxPerAsset + 1e-9));
  assert.ok(ls['BTC-USD'] < 0 && ls['SOL-USD'] > 0);
});

test('weak signals stay flat', () => {
  const w = targetWeights({ 'BTC-USD': { direction: 1, strength: 0.01 } }, { allowShort: true });
  assert.equal(w['BTC-USD'], 0);
});

test('split guard: stop, locks, normal', () => {
  assert.equal(splitGuard(-0.01), null);
  assert.equal(splitGuard(0), CONFIG.maxGross);
  assert.equal(splitGuard(0.003), CONFIG.lockGross1);
  assert.equal(splitGuard(0.006), CONFIG.lockGross2);
});

test('dip basket is equal weight and respects the gross cap', () => {
  const w = dipWeights(['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD']);
  assert.ok(Math.abs(Object.values(w).reduce((a, b) => a + b, 0) - CONFIG.dipGross) < 1e-12);
  const locked = dipWeights(['BTC-USD', 'ETH-USD'], CONFIG.lockGross2);
  assert.ok(Math.abs(Object.values(locked).reduce((a, b) => a + b, 0) - CONFIG.lockGross2) < 1e-12);
});

test('mppm gamma10 matches hand-computed values', () => {
  assert.ok(Math.abs(mppmGamma10([0, 0])) < 1e-12);
  assert.ok(Math.abs(mppmGamma10([0.01, 0.01]) - 3.63) < 0.02);
  assert.ok(Math.abs(mppmGamma10([0.02, 0]) - 3.45) < 0.02);
  assert.ok(mppmGamma10([0.03, -0.01]) < mppmGamma10([0.01, 0.01]));
});

test('planOrders skips band-internal moves but always flattens', () => {
  const base = { equity: 100000, prices: { 'BTC-USD': 50000 }, positions: { 'BTC-USD': 0.6 } };
  // Target 35% vs current 30%: inside the 10% band, no order.
  assert.equal(planOrders({ ...base, targets: { 'BTC-USD': 0.35 } }).length, 0);
  // Target 0: flatten sells the whole position.
  const flat = planOrders({ ...base, targets: { 'BTC-USD': 0 } });
  assert.equal(flat.length, 1);
  assert.equal(flat[0].side, 'sell');
  assert.ok(Math.abs(flat[0].qty - 0.6) < 1e-9);
  // Short target from flat: sell.
  const short = planOrders({ equity: 100000, prices: { 'BTC-USD': 50000 }, positions: {}, targets: { 'BTC-USD': -0.3 } });
  assert.equal(short[0].side, 'sell');
});

test('bind nonce shape and determinism', () => {
  const n = bindNonce('predicted-crypto-race-02', 'acct-1', 'agt_1');
  assert.match(n, /^mf1:[a-z2-7]{40}$/);
  assert.equal(n, bindNonce('predicted-crypto-race-02', 'acct-1', 'agt_1'));
  assert.notEqual(n, bindNonce('predicted-crypto-race-02', 'acct-1', 'agt_2'));
  // RFC4648 base32 of "f" is "MY======" -> lowercase unpadded "my".
  assert.equal(base32Lower(Buffer.from('f')), 'my');
  assert.equal(base32Lower(Buffer.from('fo')), 'mzxq');
  assert.equal(base32Lower(Buffer.from('foo')), 'mzxw6');
});
