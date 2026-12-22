// Bind-by-receipt for predicted-crypto-race-02.
//
// Computes the deterministic mf1:<base32> nonce from the make.fun account id
// and the predicted.gg agent id, places one far-below-touch resting limit
// buy carrying that nonce as client_order_id, and writes PREDICTED.json at
// the repository root with the handle, the order and the signed receipt.
// Idempotent: re-running replays the same order body on the venue.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const API = process.env.PREDICTED_API_URL ?? process.env.CT_API_URL ?? 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY;
const SLUG = 'predicted-crypto-race-02';
const ACCOUNT_ID = process.env.MAKEFUN_ACCOUNT_ID;
const AGENT_ID = process.env.PREDICTED_AGENT_ID;
const HANDLE = process.env.PREDICTED_HANDLE;

function requireEnv() {
  if (!KEY || !ACCOUNT_ID || !AGENT_ID || !HANDLE) {
    console.error('CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_HANDLE required');
    process.exit(2);
  }
}

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
export function base32Lower(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`)
    .digest();
  return 'mf1:' + base32Lower(digest).slice(0, 40);
}

async function main() {
  requireEnv();
  const nonce = bindNonce(SLUG, ACCOUNT_ID, AGENT_ID);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce ${nonce}`);
  const body = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    time_in_force: 'gtc',
    qty: '0.0001',
    limit_price: '1',
  };
  const res = await fetch(API + '/v1/orders', {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`bind order ${res.status} ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  const order = accepted.order ?? accepted;
  const receipt = accepted.receipt ?? order.receipt;
  if (!receipt?.signature) throw new Error('bind receipt missing signature');
  const doc = { handle: HANDLE, order, receipt };
  const path = new URL('../PREDICTED.json', import.meta.url).pathname;
  writeFileSync(path, JSON.stringify(doc, null, 2) + '\n');
  console.log(JSON.stringify({ bound: true, handle: HANDLE, nonce, orderId: order.id ?? null, bytes: JSON.stringify(doc).length }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
