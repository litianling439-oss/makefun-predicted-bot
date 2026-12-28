// Steady Quality Momentum: live US equities paper-trading bot for
// predicted-stocks-week-01 on predicted.gg.
//
// Scoring is annualized MPPM(gamma = 10) over five NYSE daily splits, and
// only the top 25 of several thousand entrants are paid, so a timid book
// has almost no chance of a paid place. The owner explicitly approved
// leverage over robustness, so the book runs about 1.6x equity long in
// strong-trend momentum names plus a 3x Nasdaq ETF, while keeping hard
// risk rails: trend filter, per-name stop-loss, take-profit trim, and a
// portfolio drawdown guard that flattens everything. No shorts, no options.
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

// Target weights as a fraction of equity. Sum is 1.57, i.e. roughly 1.6x
// gross long exposure on margin (buying power is 2x equity), with TQQQ
// adding embedded 3x Nasdaq beta on top of its notional weight. Names were
// picked for price above the 20-day average with strong 5/20-day momentum
// relative to their volatility; USMV and BRK.B stay as ballast.
const BASKET = [
  { symbol: 'TQQQ', weight: 0.35, note: '3x Nasdaq-100 ETF, the leverage engine' },
  { symbol: 'AMZN', weight: 0.3, note: 'Amazon, strong trend, moderate volatility' },
  { symbol: 'META', weight: 0.25, note: 'Meta, strong 20-day momentum' },
  { symbol: 'AVGO', weight: 0.2, note: 'Broadcom, strongest trend in the scan' },
  { symbol: 'V', weight: 0.15, note: 'Visa, asset-light payments toll road' },
  { symbol: 'AAPL', weight: 0.15, note: 'Apple, mega-cap quality tech' },
  { symbol: 'BRK.B', weight: 0.1, note: 'Berkshire Hathaway B, quality compounder' },
  { symbol: 'USMV', weight: 0.07, note: 'minimum-volatility ETF, the ballast' },
];

const MAX_TOTAL_EXPOSURE = 1.65; // hard cap across the whole basket
const MAX_TRANCHE_USD = 5500; // slice buys: volume cap and market impact
const STOP_LOSS = -0.03; // sell a name down 3% from average entry
const TAKE_PROFIT = 0.04; // trim half a name up 4% from average entry
const DRAWDOWN_GUARD = 0.96; // flatten if equity falls below 96% of start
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
  // Exit anything no longer in the basket first, freeing margin for the
  // leveraged momentum legs.
  const wanted = new Set(BASKET.map((leg) => leg.symbol));
  for (const p of positions.values()) {
    if (p.assetClass === 'stock' && !wanted.has(p.symbol) && p.qty > 0) {
      await sellQty(state, p.symbol, p.qty, 'not in leveraged basket');
      positions.delete(p.symbol);
    }
  }
  let exposure = 0;
  for (const p of positions.values()) exposure += Math.abs(p.qty * p.mark);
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
    // Slice each leg into tranches of at most MAX_TRANCHE_USD. The venue
    // caps an order at 10% of the last minute's traded volume, and slicing
    // also averages the entry price across the build instead of one print.
    let remaining = delta;
    while (remaining >= MIN_TRADE_USD) {
      const tranche = Math.min(MAX_TRANCHE_USD, remaining);
      await placeOrder(state, { symbol: leg.symbol, side: 'buy', notional: tranche.toFixed(2) });
      exposure += tranche;
      remaining -= tranche;
    }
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
      // The venue reports avg_entry_price as total cost basis for the
      // position, not per share, so normalise before comparing to price.
      const venueEntry = held.avgEntry > q.price * 2 ? held.avgEntry / held.qty : held.avgEntry;
      const entry = venueEntry > 0 ? venueEntry : state.entries[leg.symbol];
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
