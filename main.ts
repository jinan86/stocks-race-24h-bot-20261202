// stocks-race-24h bot: adaptive trend core + small dip-swing layer.
//
// Idea: the 24h dev window is a flat, slightly upward-drifting market where
// every churny baseline loses money to the ~42 bps round-trip cost. So the
// core only holds an asset while its trailing 120-minute return beats its own
// trailing volatility (adaptive threshold, so the quiet ETF and the jumpy
// NVDAX get thresholds sized to themselves), checked every 30 bars, and a
// small $30 swing layer buys dips inside an uptrend and sells the recovery.
// Small size keeps the extra trades the guardrail wants cheap.
//
// All decisions are pure functions of the bars seen so far: no clock, no
// randomness, no environment. Prices are handled as float64 closes for the
// signal math (deterministic on one Node build); money stays bigint.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- core trend parameters ---------------------------------------------
/** Lookback for the trend return and the volatility estimate, in bars. */
const LOOKBACK = 120;
/** Core decisions are revisited this often, in bars. */
const CORE_EVERY = 30;
/** Buy when the trailing return exceeds BUY_MULT x trailing 120-bar sigma. */
const BUY_MULT = 1.0;
/** Sell the core when the trailing return falls below -SELL_MULT x sigma. */
const SELL_MULT = 0.5;

// --- swing layer parameters --------------------------------------------
/** One swing trade's notional, in quote units ($30). */
const SWING_NOTIONAL = 30_000_000n;
/** Buy the dip this far (bps) below the trailing SWING_LOOK-bar high. */
const SWING_DIP_BPS = 50;
/** Sell the swing lot this far (bps) above its entry close. */
const SWING_REC_BPS = 50;
/** Stop the swing lot out this far (bps) below its entry close. */
const SWING_STOP_BPS = 80;
/** Trailing window for the dip high, in bars. */
const SWING_LOOK = 30;
/** Give up on a swing lot after this many bars. */
const SWING_MAXHOLD = 180;

// --- protocol / safety ---------------------------------------------------
/** Slippage cap on every order, in bps past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 150;
/** No new entries in the last bars: a buy there would fill and be flattened. */
const STOP_ENTRIES_AFTER_SEQ = 1420;

// --- per-symbol bar history ---------------------------------------------
/** Closes as float64, oldest first, per symbol. */
const closes = new Map<string, number[]>();

function pushCloses(batch: Batch): void {
  for (const bar of batch.bars) {
    const arr = closes.get(bar.symbol) ?? [];
    arr.push(Number(bar.c));
    closes.set(bar.symbol, arr);
  }
}

/**
 * Trailing 120-bar return (bps) and trailing 120-bar sigma (bps) for a
 * symbol at the current close: sigma is the RMS 1-minute log return over the
 * lookback, scaled by sqrt(LOOKBACK). Null before LOOKBACK closes.
 */
function trend(state: BarsState, symbol: string): { retBps: number; sigmaBps: number } | null {
  const arr = closes.get(symbol);
  if (arr === undefined || arr.length <= LOOKBACK) return null;
  const now = arr[arr.length - 1];
  const then = arr[arr.length - 1 - LOOKBACK];
  const retBps = ((now - then) / then) * 10000;
  let sumSq = 0;
  for (let j = arr.length - LOOKBACK; j < arr.length; j++) {
    const r = Math.log(arr[j] / arr[j - 1]);
    sumSq += r * r;
  }
  const sigmaBps = Math.sqrt(sumSq / LOOKBACK) * Math.sqrt(LOOKBACK) * 10000;
  return { retBps, sigmaBps };
}

/** Highest close of the last `n` bars including the current one, or null. */
function trailingHigh(symbol: string, n: number): number | null {
  const arr = closes.get(symbol);
  if (arr === undefined || arr.length < n) return null;
  let hi = -Infinity;
  for (let j = arr.length - n; j < arr.length; j++) if (arr[j] > hi) hi = arr[j];
  return hi;
}

// --- swing lots, tracked from fills -------------------------------------
interface SwingLot { qty: bigint; entry: number; bar: number }
interface PendingBuy { symbol: string; entry: number; bar: number }
/** Open swing lot per symbol (at most one). */
const lots = new Map<string, SwingLot>();
/** Swing buys decided but not yet filled, by client id. */
const pending = new Map<string, PendingBuy>();
let nextId = 1;
const cid = (prefix: string): string => `${prefix}${nextId++}`;

/** Fold this batch's fills into the lot books. */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.client_id.startsWith('sb')) pending.delete(fill.client_id);
      continue;
    }
    if (fill.client_id.startsWith('sb')) {
      const p = pending.get(fill.client_id);
      pending.delete(fill.client_id);
      if (p !== undefined) lots.set(p.symbol, { qty: BigInt(fill.qty), entry: p.entry, bar: p.bar });
    } else if (fill.client_id.startsWith('ss')) {
      lots.delete(fill.symbol);
    }
  }
}

/**
 * Swing decisions for one batch: exit open lots on recovery / stop / stale /
 * trend break, and buy a fresh dip inside an uptrend. Appends to `orders`
 * and returns the cash the buys committed (quote units).
 */
function swingLayer(state: BarsState, batch: Batch, orders: OrderInput[]): bigint {
  let spent = 0n;
  const cashLeft = (): bigint => state.cash - spent;
  for (const { symbol } of state.hello.symbols) {
    const arr = closes.get(symbol);
    if (arr === undefined || arr.length === 0) continue;
    const close = arr[arr.length - 1];
    const tr = trend(state, symbol);
    // --- exits for the open lot ---
    const lot = lots.get(symbol);
    if (lot !== undefined) {
      const gainBps = ((close - lot.entry) / lot.entry) * 10000;
      const trendBroken = tr !== null && tr.retBps < -SELL_MULT * tr.sigmaBps;
      if (gainBps >= SWING_REC_BPS || gainBps <= -SWING_STOP_BPS || batch.seq - lot.bar >= SWING_MAXHOLD || trendBroken) {
        // Keep the lot booked until its sell fill arrives (applyFills drops
        // it then); a rejected sell is simply retried on the next bar.
        orders.push({ side: 'sell', symbol, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid('ss') });
      }
      continue;
    }
    // --- entries: a dip inside an uptrend, one lot at a time ---
    if (pendingHas(symbol)) continue;
    if (batch.seq > STOP_ENTRIES_AFTER_SEQ) continue;
    const hi = trailingHigh(symbol, SWING_LOOK);
    if (hi === null || tr === null) continue;
    const dipBps = ((close - hi) / hi) * 10000;
    if (dipBps <= -SWING_DIP_BPS && tr.retBps > 0 && cashLeft() >= SWING_NOTIONAL) {
      const id = cid('sb');
      orders.push({ side: 'buy', symbol, notional_quote_units: SWING_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      pending.set(id, { symbol, entry: close, bar: batch.seq });
      spent += SWING_NOTIONAL;
    }
  }
  return spent;
}

function pendingHas(symbol: string): boolean {
  for (const p of pending.values()) if (p.symbol === symbol) return true;
  return false;
}

/**
 * Core trend layer, revisited every CORE_EVERY bars: sell the whole core of
 * an asset whose trailing return fell below -SELL_MULT x sigma, and buy a
 * quarter of equity in an asset whose trailing return tops BUY_MULT x sigma.
 * `spent` is the cash the swing layer already committed this reply; buys in
 * this reply may together spend at most the cash on hand (sells in the same
 * reply never fund a buy).
 */
function coreLayer(state: BarsState, batch: Batch, orders: OrderInput[], spent: bigint): void {
  if (batch.seq < LOOKBACK || batch.seq % CORE_EVERY !== 0) return;
  const sells: SellInput[] = [];
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    if (held === undefined) continue;
    const tr = trend(state, symbol);
    if (tr === null) continue;
    if (tr.retBps < -SELL_MULT * tr.sigmaBps) {
      const lotQty = lots.get(symbol)?.qty ?? 0n;
      const coreQty = held.qty - lotQty;
      if (coreQty > 0n) sells.push({ side: 'sell', symbol, qty: coreQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid('cs') });
    }
  }
  for (const s of sells) orders.push(s);
  if (batch.seq > STOP_ENTRIES_AFTER_SEQ) return;
  const target = state.equity / 4n;
  let cashLeft = state.cash - spent;
  for (const { symbol } of state.hello.symbols) {
    if (state.positions.has(symbol)) continue;
    const tr = trend(state, symbol);
    if (tr === null) continue;
    if (tr.retBps > BUY_MULT * tr.sigmaBps) {
      const amt = target < cashLeft ? target : cashLeft;
      if (amt >= 1_000_000n) {
        orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid('cb') });
        cashLeft -= amt;
      }
    }
  }
}

await runBars({
  onBatch(state, batch) {
    pushCloses(batch);
    applyFills(batch);
    const orders: OrderInput[] = [];
    const spent = swingLayer(state, batch, orders);
    coreLayer(state, batch, orders, spent);
    return orders;
  },
});
