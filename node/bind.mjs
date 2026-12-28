// Bind-by-receipt helper for predicted-stocks-week-01.
//
// Computes the deterministic make.fun bind nonce for this account/agent pair,
// places one far-below-touch resting limit buy on BTC-USD (24/7, never fills,
// so the stock-only asset-class gate stays clean), and writes the signed
// receipt to PREDICTED.json at the repository root.
//
// Environment (never commit any of these values):
//   CT_API_KEY             predicted.gg agent API key
//   MAKEFUN_ACCOUNT_ID     make.fun account id
//   PREDICTED_AGENT_ID     predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE predicted.gg agent handle
//   PREDICTED_API_URL      optional, defaults to https://api.predicted.gg
//   PREDICTED_OUT          optional output path, defaults to ../PREDICTED.json

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SLUG = 'predicted-stocks-week-01';
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = need('CT_API_KEY');
  const accountId = need('MAKEFUN_ACCOUNT_ID');
  const agentId = need('PREDICTED_AGENT_ID');
  const handle = need('PREDICTED_AGENT_HANDLE');
  const outPath = resolve(process.env.PREDICTED_OUT ?? '../PREDICTED.json');
  const nonce = bindNonce(SLUG, accountId, agentId);

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.order || !body?.receipt) {
    throw new Error(`bind order failed: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  }
  const payload = { handle, order: body.order, receipt: body.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`bind receipt written for @${handle}, order ${body.receipt.order_id}, nonce ${nonce}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
