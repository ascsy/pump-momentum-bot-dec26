// Momentum rotation bot for the pump.fun replay (agent-fun/replay/v2).
//
// The harness says hello once, then sends one batch per slot; this bot
// answers each batch with orders decided from that batch and earlier slots.
//
// Entry: a young coin (created in this window) whose price has already run
// well above its launch price on real liquidity, with many trades from many
// distinct buyers, buy volume dominating sell volume, positive recent
// momentum and no deep pullback from its peak. Size is capped by the
// 1%-of-real-reserve rule and by a fixed stake. Exit: take profit, a
// trailing stop once well in profit, a hard stop, and time/stagnation stops
// so the five position slots keep rotating through at least twenty distinct
// coins. Late in the window (judged by creates seen) the entry bar drops if
// too few coins have been traded, so the round-trip guardrail is met.
// Deterministic: no clock, no environment, no randomness.

import { LAMPORTS_PER_SOL, runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const STAKE = 20_000_000n; // 0.02 SOL max per coin: capital preservation first
const MIN_BUY = 12_000_000n; // 0.012 SOL; round trips must clear 0.01 SOL
const MAX_COINS = 28; // enough for the 20-coin guardrail, no churn beyond it
const SLIPPAGE_BPS = 10_000; // wide open: a failed order costs far more

interface Stats {
  created: number | null;
  creator: string;
  firstPrice: number;
  peak: number;
  trades: number;
  buyFlow: number;
  sellFlow: number;
  buyers: Set<string>;
  creatorSold: boolean;
  hist: Array<[number, number]>;
}

interface Held {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  sold: boolean;
}

const stats = new Map<string, Stats>();
const heldInfo = new Map<string, Held>();
const entered = new Set<string>();
let createsSeen = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves <= 0n || c.virtual_quote_reserves <= 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function noteEvent(state: BotState, e: { event: string; mint: string; slot: number }): void {
  const mint = e.mint;
  const price = priceOf(state, mint);
  if (e.event === 'CreateEvent') {
    createsSeen += 1;
    if (!stats.has(mint)) {
      const creator = (e as { creator?: string }).creator ?? '';
      stats.set(mint, {
        created: e.slot, creator, firstPrice: price, peak: price, trades: 0,
        buyFlow: 0, sellFlow: 0, buyers: new Set(), creatorSold: false, hist: [],
      });
    }
    return;
  }
  if (e.event !== 'TradeEvent') return;
  let st = stats.get(mint);
  if (st === undefined) {
    // First seen through a trade: no launch price, never entered.
    st = {
      created: null, creator: '', firstPrice: price, peak: price, trades: 0,
      buyFlow: 0, sellFlow: 0, buyers: new Set(), creatorSold: false, hist: [],
    };
    stats.set(mint, st);
  }
  const t = e as { is_buy?: boolean; user?: string; quote_amount?: string };
  const amount = Number(t.quote_amount ?? '0');
  if (t.is_buy) {
    st.buyFlow += amount;
    if (t.user) st.buyers.add(t.user);
  } else {
    st.sellFlow += amount;
    if (t.user && t.user === st.creator) st.creatorSold = true;
  }
  st.trades += 1;
  if (price > st.peak) st.peak = price;
  st.hist.push([e.slot, price]);
  while (st.hist.length > 0 && st.hist[0][0] < e.slot - 3000) st.hist.shift();
}

function priceAgo(st: Stats, slot: number, back: number): number | null {
  const target = slot - back;
  let found: number | null = null;
  for (const [s, p] of st.hist) {
    if (s > target) break;
    found = p;
  }
  return found;
}

function entryBar(): [number, number, number, number] {
  // min launch multiple, min real quote (SOL), min trades, min distinct buyers
  if (createsSeen > 900 && entered.size < 22) return [1.25, 1.5, 8, 5];
  if (createsSeen > 600 && entered.size < 14) return [1.45, 2.0, 14, 8];
  return [1.8, 3.0, 25, 14];
}

function wantEntry(state: BotState, mint: string, slot: number): bigint {
  const st = stats.get(mint);
  const curve = state.curves.get(mint);
  if (st === undefined || curve === undefined || curve.complete) return 0n;
  if (st.created === null || entered.has(mint) || heldInfo.has(mint)) return 0n;
  if (entered.size >= MAX_COINS) return 0n;
  const age = slot - st.created;
  if (age < 20 || age > 12000) return 0n;
  const price = priceOf(state, mint);
  if (price <= 0 || st.firstPrice <= 0) return 0n;
  const multiple = price / st.firstPrice;
  const [minMult, minReal, minTrades, minBuyers] = entryBar();
  if (multiple < minMult || multiple > 7.0) return 0n;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < minReal || realSol > 45) return 0n;
  if (st.trades < minTrades || st.buyers.size < minBuyers) return 0n;
  if (st.creatorSold) return 0n;
  if (price < 0.88 * st.peak) return 0n;
  const past = priceAgo(st, slot, 150);
  if (past !== null && price < 1.02 * past) return 0n;
  if (st.buyFlow < 1.6 * Math.max(1, st.sellFlow)) return 0n;
  const cap = state.maxBuyLamports(mint);
  const amount = cap < STAKE ? cap : STAKE;
  return amount < MIN_BUY ? 0n : amount;
}

function exitOrders(state: BotState, slot: number, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const mint of state.positions.keys()) {
    if (orders.length >= budget) break;
    const info = heldInfo.get(mint);
    const curve = state.curves.get(mint);
    if (info === undefined || curve === undefined || curve.complete || info.sold) continue;
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    if (price > info.peakPrice) info.peakPrice = price;
    const pnl = info.entryPrice > 0 ? price / info.entryPrice - 1 : 0;
    const heldSlots = slot - info.entrySlot;
    let sell = false;
    if (pnl >= 0.38) sell = true;
    else if (info.peakPrice >= 1.20 * info.entryPrice && price <= 0.87 * info.peakPrice) sell = true;
    else if (pnl <= -0.16) sell = true;
    else if (heldSlots >= 1400 && pnl < 0.03) sell = true;
    else if (heldSlots >= 3000 && pnl < 0.12) sell = true;
    else if (heldSlots >= 7000) sell = true;
    if (sell) {
      info.sold = true;
      orders.push({
        side: 'sell', mint,
        token_amount: state.positions.get(mint)!.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    for (const e of batch.events) noteEvent(state, e);
    const caps = state.hello.caps;
    const orders = exitOrders(state, slot, caps.max_orders_per_batch);
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    if (slotsFree > 0 && orders.length < caps.max_orders_per_batch) {
      const seen: string[] = [];
      for (const e of batch.events) if (!seen.includes(e.mint)) seen.push(e.mint);
      const scored: Array<[number, string, bigint]> = [];
      for (const mint of seen) {
        const amount = wantEntry(state, mint, slot);
        if (amount > 0n) {
          const st = stats.get(mint)!;
          scored.push([-(priceOf(state, mint) / st.firstPrice), mint, amount]);
        }
      }
      scored.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
      for (const [, mint, amount] of scored) {
        if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
        entered.add(mint);
        const p = priceOf(state, mint);
        heldInfo.set(mint, { entryPrice: p, entrySlot: slot, peakPrice: p, sold: false });
        free -= amount + tx;
        slotsFree -= 1;
      }
    }
    return orders;
  },
});
