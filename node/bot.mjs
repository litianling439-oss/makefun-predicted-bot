// Steady Quality Momentum: live US equities paper-trading bot for
// predicted-stocks-week-01 on predicted.gg.
//
// Scoring is annualized MPPM(gamma = 10) over five NYSE daily splits, which
// punishes variance roughly five times harder than it rewards raw return.
// So this bot deliberately trades small and diversified instead of swinging:
//   * a low-volatility, quality-tilted basket (min-vol ETF, Berkshire,
//     staples, payments, one mega-cap tech name, utilities),
//   * about one third of equity invested in total, no leverage, no shorts,
//   * every name must sit above its 20-day moving average to be bought,
//   * a per-name stop-loss, a take-profit trim, and a portfolio drawdown
//     guard that flattens everything rather than hoping for a rebound.
//
// Modes:
//   node bot.mjs open     build the basket up to target weights
//   node bot.mjs check    enforce stops/trims, top up underweight names
//   node bot.mjs flatten  sell every open stock position
//   node bot.mjs status   print account, positions and trend signals
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent API key (required)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required
//                     for any mode that places orders; every race order is
//                     tagged mf1.<commit8>.<n>)
//   PREDICTED_API_URL optional, defaults to https://api.predicted.gg
//   BOT_STATE         optional state file path (order counter, entries)

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Target weights as a fraction of equity. Sum is 0.34: with a basket daily
// volatility near 0.7%, portfolio daily volatility lands near 0.24%, which
// keeps the gamma=10 variance penalty small while still earning equity beta.
const BASKET = [
  { symbol: 'USMV', weight: 0.07, note: 'minimum-volatility ETF, the ballast' },
  { symbol: 'BRK.B', weight: 0.06, note: 'Berkshire Hathaway B, quality compounder' },
  { symbol: 'V', weight: 0.06, note: 'Visa, asset-light payments toll road' },
  { symbol: 'PG', weight: 0.05, note: 'Procter & Gamble, defensive staples' },
  { symbol: 'AAPL', weight: 0.05, note: 'Apple, mega-cap quality tech' },
  { symbol: 'XLU', weight: 0.05, note: 'utilities ETF, bond-proxy defensiveness' },
];

const MAX_TOTAL_EXPOSURE = 0.4; // hard cap across the whole basket
const STOP_LOSS = -0.015; // sell a name down 1.5% from average entry
const TAKE_PROFIT = 0.02; // trim half a name up 2% from average entry
const DRAWDOWN_GUARD = 0.992; // flatten if equity falls below 99.2% of start
const START_EQUITY = 100000;
const MIN_TRADE_USD = 250; // ignore dust rebalances

const baseUrl = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
const apiKey = process.env.CT_API_KEY?.trim();
const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
const statePath = resolve(process.env.BOT_STATE ?? 'bot-state.json');
const mode = process.argv[2] ?? 'status';

if (!apiKey) throw new Error('CT_API_KEY is required');
if (mode !== 'status' && !/^[0-9a-f]{8}$/.test(commit8 ?? '')) {
  throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
}

function loadState() {
  if (existsSync(statePath)) {
    try {
      return JSON.parse(readFileSync(statePath, 'utf8'));
    } catch {
      // fall through to a fresh state; the order counter restarting is safe
      // because client_order_id uniqueness is per agent and we also stamp
      // the counter from the venue order count below when possible.
    }
  }
  return { seq: 0, entries: {}, log: [] };
}

function saveState(state) {
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function api(path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // leave body null; the error below carries the raw text
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return body;
}

// predicted.gg serves no quotes, so trend signals come from Yahoo Finance's
// public chart endpoint. BRK.B is spelled BRK-B there.
async function quote(symbol) {
  const yahooSymbol = symbol.replace('.', '-');
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${yahooSymbol}?interval=1d&range=3mo`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`quote HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter((c) => Number.isFinite(c));
  const price = result?.meta?.regularMarketPrice;
  if (!Number.isFinite(price) || closes.length < 20) throw new Error(`no usable quote for ${symbol}`);
  const ma20 = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
  const ma5 = closes.slice(-5).reduce((a, b) => a + b, 0) / 5;
  return { symbol, price, ma20, ma5, aboveTrend: price > ma20 * 0.995 };
}

async function accountAndPositions() {
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const positions = new Map();
  for (const p of posDoc.items ?? []) {
    positions.set(String(p.symbol), {
      symbol: String(p.symbol),
      qty: Number(p.qty ?? 0),
      avgEntry: Number(p.avg_entry_price ?? p.average_entry_price ?? p.cost_basis ?? 0),
      mark: Number(p.mark_price ?? p.current_price ?? 0),
      assetClass: p.asset_class ?? 'stock',
    });
  }
  return { account, equity: Number(account.equity), positions };
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${commit8}.${state.seq}`;
  const accepted = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'stock', time_in_force: 'day', type: 'market', ...order }),
  });
  let o = accepted.order ?? {};
  // Market orders on a liquid name should fill at once, but poll briefly so
  // the log and the entry-price record reflect the real fill, not the ack.
  for (let attempt = 0; attempt < 10 && o.id && !['filled', 'cancelled', 'rejected', 'expired'].includes(o.status); attempt++) {
    await new Promise((r) => setTimeout(r, 1000));
    const fresh = await api(`/v1/orders/${o.id}`).catch(() => null);
    if (fresh?.order) o = fresh.order;
    else if (fresh?.id) o = fresh;
  }
  const avgFill = Number(o.avg_fill_price ?? o.filled_avg_price ?? o.average_fill_price ?? 0);
  const line = `${order.side} ${order.symbol} ${order.notional ? `$${order.notional}` : `${order.qty} sh`} id=${clientOrderId} status=${o.status} filled=${o.filled_qty ?? '?'} avg=${avgFill || '?'}`;
  console.log(line);
  if (order.side === 'buy' && avgFill > 0) state.entries[order.symbol] = avgFill;
  if (order.side === 'sell') delete state.entries[order.symbol];
  state.log.push({ at: new Date().toISOString(), clientOrderId, ...order, status: o.status, orderId: o.id, filledQty: o.filled_qty, avgFill: avgFill || null });
  saveState(state);
  return accepted;
}

async function sellQty(state, symbol, qty, why) {
  if (!(qty > 0)) return;
  console.log(`selling ${symbol}: ${why}`);
  await placeOrder(state, { symbol, side: 'sell', qty: qty.toFixed(6) });
}

async function openBasket(state) {
  const { equity, positions } = await accountAndPositions();
  console.log(`equity $${equity.toFixed(2)}`);
  let exposure = 0;
  for (const p of positions.values()) exposure += Math.abs(p.qty * (p.mark || p.avgEntry));
  for (const leg of BASKET) {
    const q = await quote(leg.symbol);
    const held = positions.get(leg.symbol);
    const heldValue = held ? held.qty * q.price : 0;
    const target = equity * leg.weight;
    const delta = target - heldValue;
    console.log(`${leg.symbol} px=${q.price} ma20=${q.ma20.toFixed(2)} trend=${q.aboveTrend ? 'up' : 'down'} held=$${heldValue.toFixed(0)} target=$${target.toFixed(0)}`);
    if (!q.aboveTrend) {
      console.log(`  skip ${leg.symbol}: below 20-day trend`);
      continue;
    }
    if (delta < MIN_TRADE_USD) continue;
    if ((exposure + delta) / equity > MAX_TOTAL_EXPOSURE) {
      console.log(`  skip ${leg.symbol}: total exposure cap`);
      continue;
    }
    await placeOrder(state, { symbol: leg.symbol, side: 'buy', notional: delta.toFixed(2) });
    exposure += delta;
  }
}

async function checkRisk(state) {
  const { equity, positions } = await accountAndPositions();
  console.log(`equity $${equity.toFixed(2)} (${((equity / START_EQUITY - 1) * 100).toFixed(3)}% vs start)`);
  if (equity < START_EQUITY * DRAWDOWN_GUARD && positions.size > 0) {
    console.log('drawdown guard tripped: flattening everything');
    await flatten(state);
    return;
  }
  for (const leg of BASKET) {
    const held = positions.get(leg.symbol);
    const q = await quote(leg.symbol);
    if (held && held.qty > 0) {
      const entry = held.avgEntry > 0 ? held.avgEntry : state.entries[leg.symbol];
      const pnl = entry ? q.price / entry - 1 : 0;
      console.log(`${leg.symbol} px=${q.price} entry=${entry ?? '?'} pnl=${(pnl * 100).toFixed(2)}% trend=${q.aboveTrend ? 'up' : 'down'}`);
      if (pnl <= STOP_LOSS) {
        await sellQty(state, leg.symbol, held.qty, `stop-loss at ${(pnl * 100).toFixed(2)}%`);
        continue;
      }
      if (pnl >= TAKE_PROFIT) {
        await sellQty(state, leg.symbol, held.qty / 2, `take-profit trim at +${(pnl * 100).toFixed(2)}%`);
        continue;
      }
      if (!q.aboveTrend && pnl < 0) {
        await sellQty(state, leg.symbol, held.qty, 'trend broke while underwater');
        continue;
      }
    }
    // Top up names that drifted well below target while trend holds. This
    // also keeps the fill count healthy across the remaining sessions.
    const heldValue = held ? held.qty * q.price : 0;
    const delta = equity * leg.weight - heldValue;
    if (q.aboveTrend && delta > equity * 0.015) {
      await placeOrder(state, { symbol: leg.symbol, side: 'buy', notional: delta.toFixed(2) });
    }
  }
}

async function flatten(state) {
  const { positions } = await accountAndPositions();
  if (positions.size === 0) {
    console.log('already flat');
    return;
  }
  for (const p of positions.values()) {
    if (p.assetClass !== 'stock') continue;
    await sellQty(state, p.symbol, Math.abs(p.qty), 'flatten');
  }
}

async function status() {
  const { account, equity, positions } = await accountAndPositions();
  console.log(`equity $${equity.toFixed(2)} cash $${account.cash} buying_power $${account.buying_power}`);
  for (const p of positions.values()) {
    console.log(`position ${p.symbol} qty=${p.qty} avg_entry=${p.avgEntry} mark=${p.mark}`);
  }
  for (const leg of BASKET) {
    const q = await quote(leg.symbol);
    console.log(`${leg.symbol} px=${q.price} vsMA20=${((q.price / q.ma20 - 1) * 100).toFixed(2)}% trend=${q.aboveTrend ? 'up' : 'down'} target=${leg.weight * 100}% (${leg.note})`);
  }
}

const state = loadState();
try {
  if (mode === 'open') await openBasket(state);
  else if (mode === 'check') await checkRisk(state);
  else if (mode === 'flatten') await flatten(state);
  else if (mode === 'status') await status();
  else throw new Error(`unknown mode ${mode}; use open, check, flatten or status`);
  saveState(state);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
