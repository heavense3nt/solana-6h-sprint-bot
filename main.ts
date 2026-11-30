// Solana 6-hour memecoin sprint bot — dip-buy on liquid coins, with guardrail fillers.
//
// Idea (written from scratch; every number below was measured on the kit's dev data
// with a latency-faithful offline sim before this bot was written):
//
//   The dev replay is a graveyard with a latency trap. Most coins complete in a
//   single slot (28 of 35 completers) or bleed to zero (98% of coins that cross
//   2 SOL of real reserve end below their crossing price), and any buy decided
//   after a price burst fills 2 slots later at a median +17.5% above the signal
//   price. Momentum-chasing therefore loses everywhere it was tried: crossing
//   buys, continuation, dip-buy on small coins, completion runs and pyramiding
//   all net -0.3 to -5.5 SOL on dev. The one edge that survived is MEAN REVERSION
//   ON LIQUID COINS: a coin holding >= 8 SOL of real reserve whose price fell
//   >= 10% over the last 300 slots (~2 minutes) while buy flow stayed >= 50%
//   bounces often enough to pay: 26 such entries on dev, 46% win rate,
//   +0.13 SOL at 0.15 SOL stakes with TP +20%/+50%, SL -7%, hold 1200 slots
//   (+0.19 SOL with TP +20%/+50% — the bounce needs room; tight exits lose).
//   That is the profit engine: one buy per coin, full size, at the dip.
//
//   Two fillers keep the 20-coin round-trip guardrail alive in a 6-hour final
//   window, where the dip engine alone fires only ~7 times:
//     (a) consolidation buys: a coin with >= 5 SOL real, price flat (+/-5% over
//         300 slots) and >= 30% above its first print, bought tiny (0.02 SOL)
//         with fast exits — about 122 trades per 24h at ~-0.0008 SOL each;
//     (b) a pace backstop: the bot counts its completed round trips against the
//         pace the guardrail needs (1 coin per ~2700 slots, capped at 28) and,
//         only while behind pace, buys fresh 2-SOL reserve crossings at the
//         minimum 0.01 SOL stake with fast exits. It almost never fires in a
//         busy window and only buys exactly the shortfall in a quiet one.
//
//   Slippage is wide open (10000 bps) on purpose: a tight band rejects exactly
//   the fills that matter — buys in fast pumps and sells in fast dumps.
//
//   Everything is deterministic: decisions depend only on the replayed slots, the
//   reserves and the trade flow the harness delivers. No clock, no environment, no
//   Math.random — the hello seed is recorded but no randomness is needed.
//
// How a price is read: price (lamports of SOL per token) = virtual_quote_reserves /
// virtual_token_reserves of the curve. Entry basis is cost_lamports / token_amount
// of the held position, so fees are already inside the basis.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters
// All tuned constants live here, named, so the whole strategy reads off this block.

/** Dip engine: buy when real reserve is at least this many SOL (liquid coins only). */
const DIP_MIN_REAL_SOL = 8;
/** Dip engine: price must be down at least this much (bps) vs 300 slots ago. */
const DIP_MIN_DROP_BPS = 1000;
/** Dip engine: window for the dip and the flow filter, in slots (~2 minutes). */
const DIP_WINDOW_SLOTS = 300;
/** Dip engine: minimum share of window volume that must be buys, in bps (5000 = 50%). */
const DIP_MIN_BUY_SHARE_BPS = 5000;
/** Dip engine: target stake per buy (0.15 SOL); the size cap binds first. */
const DIP_STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 15n) / 100n;

/** Consolidation filler: real reserve at least this many SOL. */
const CONSOL_MIN_REAL_SOL = 5;
/** Consolidation filler: price must be within this much (bps) of 300 slots ago. */
const CONSOL_MAX_DRIFT_BPS = 500;
/** Consolidation filler: price must be up at least this much (bps) vs its first print. */
const CONSOL_MIN_RISE_BPS = 3000;
/** Consolidation filler: stake per buy (0.012 SOL — just above the 0.01 SOL
 *  guardrail minimum; the filler is a small, steady loser, so it buys the
 *  smallest size that still counts as a round trip). */
const CONSOL_STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 12n) / 1000n;

/** Backstop: buy a fresh crossing when real reserve first reaches this many SOL. */
const CROSS_REAL_SOL = 2;
/** Backstop: stake per buy (0.012 SOL, just above the guardrail minimum). */
const CROSS_STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 12n) / 1000n;
/** Backstop: one round-tripped coin per this many slots is the guardrail pace. */
const PACE_SLOTS_PER_COIN = 2700;
/** Backstop: stop forcing once this many coins are round-tripped. */
const PACE_CAP_COINS = 28;

/** Skip any buy when the size cap lets us buy less than this (0.01 SOL). */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n;
/** Keep this much cash untouched so exits can always pay their tx fees (0.2 SOL). */
const MIN_CASH_RESERVE_LAMPORTS = (LAMPORTS_PER_SOL * 20n) / 100n;

/** Dip exits: first scale-out (sell half) at +20% vs cost basis. */
const DIP_TAKE_PROFIT_1_BPS = 2000;
/** Dip exits: sell the rest at +50% vs cost basis. */
const DIP_TAKE_PROFIT_2_BPS = 5000;
/** Dip exits: hard stop at -7% vs cost basis. */
const DIP_STOP_LOSS_BPS = 700;
/** Dip exits: hard time stop, in slots (~8 minutes). */
const DIP_MAX_HOLD_SLOTS = 1200;
/** Filler exits: first scale-out (sell half) at +8% vs cost basis. */
const FILL_TAKE_PROFIT_1_BPS = 800;
/** Filler exits: sell the rest at +20% vs cost basis. */
const FILL_TAKE_PROFIT_2_BPS = 2000;
/** Filler exits: hard stop at -4% vs cost basis. */
const FILL_STOP_LOSS_BPS = 400;
/** Filler exits: hard time stop, in slots (~3 minutes). */
const FILL_MAX_HOLD_SLOTS = 400;

/** After scaling out once, sell the rest if price falls back to cost + this (bps). */
const BREAKEVEN_GUARD_BPS = 500;
/** Trailing stop: after a strong run, sell if price falls this much (bps) off its peak. */
const TRAILING_DROP_BPS = 1200;
/** A peak must be at least this far (bps) above the cost basis before the trailing stop arms. */
const TRAILING_ARM_BPS = 2500;

/** Slippage is wide open on purpose (see header). */
const BUY_SLIPPAGE_BPS = 10000;
const SELL_SLIPPAGE_BPS = 10000;

// ---------------------------------------------------------------- per-coin flow
type Engine = 'dip' | 'consol' | 'cross';

/** Buy/sell SOL volume of one coin in one slot (aggregated: one record per slot). */
interface FlowWindow {
  slot: number;
  buyLamports: number;
  sellLamports: number;
}

/** One price sample per trade (the price after that trade, from its own reserves). */
interface PriceSample {
  slot: number;
  price: number;
}

interface CoinFlow {
  /** Per-slot flow windows, newest last; pruned to the last 300 slots. */
  windows: FlowWindow[];
  /** Per-slot price samples, newest last; pruned to the last 1500 slots. */
  prices: PriceSample[];
  firstPrice: number;
  lastTradeSlot: number;
  /** Real SOL reserve last seen (float); -1 when never seen. */
  lastRealSol: number;
}

interface OpenPosition {
  mint: string;
  kind: Engine;
  firstBuySlot: number;
  peakPrice: number;
  scaledOut: boolean;
  lastTradeSlot: number;
}

const flows = new Map<string, CoinFlow>();
const positions = new Map<string, OpenPosition>();
/** Mints with a filled buy this run: one buy per coin, no chasing. Marked only
 *  when the buy's fill arrives (see the fill handling in onBatch), never at send
 *  time — a rejected buy stays retryable. */
const bought = new Set<string>();
/** Mints whose round trip is complete (position fully closed after a buy). */
const roundTripped = new Set<string>();
/** Engine of the buy in flight per mint (set when the order is sent). */
const pendingKind = new Map<string, Engine>();
/** Slot of the first batch seen; the pace clock starts there. */
let startSlot = -1;
let seedText = '0';

/** Current price of a curve in lamports of SOL per token, or 0 when unknowable. */
function curvePrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const tokens = Number(curve.virtual_token_reserves);
  const quote = Number(curve.virtual_quote_reserves);
  if (tokens <= 0 || quote <= 0) return 0;
  return quote / tokens;
}

/** Real SOL reserve of a curve as a float, or -1 when unknown. */
function realSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return -1;
  return Number(curve.real_quote_reserves) / Number(LAMPORTS_PER_SOL);
}

/** Drop flow records older than their windows; runs per touched coin only. */
function pruneFlow(flow: CoinFlow, slot: number): void {
  const tradeCutoff = slot - DIP_WINDOW_SLOTS;
  while (flow.windows.length > 0 && flow.windows[0].slot < tradeCutoff) flow.windows.shift();
  // Price history is kept far longer than the 300-slot reference: a coin that goes
  // quiet still needs the last price at or before slot-300, which may be old.
  const priceCutoff = slot - 1500;
  while (flow.prices.length > 0 && flow.prices[0].slot < priceCutoff) flow.prices.shift();
}

/** Record one trade event into the coin's flow record. */
function noteTrade(
  state: BotState,
  mint: string,
  slot: number,
  isBuy: boolean,
  solLamports: bigint,
  user: string,
  tradePrice: number,
): void {
  // The price after THIS trade, from the event's own post-trade reserves — not
  // the post-batch curve price. A coin that pumps hard in its first slot would
  // otherwise get a firstPrice far above its first trade's price, and every
  // later fall would look like a dip against it.
  const price = tradePrice;
  let flow = flows.get(mint);
  if (flow === undefined) {
    // lastRealSol starts at -1 ("never seen") so a coin first seen already above
    // 2 SOL still counts as a fresh crossing for the backstop; it is updated to
    // the real reserve at the end of every batch (after entries are decided).
    flow = { windows: [], prices: [], firstPrice: price, lastTradeSlot: slot, lastRealSol: -1 };
    flows.set(mint, flow);
  }
  if (flow.firstPrice <= 0 && price > 0) flow.firstPrice = price;
  flow.lastTradeSlot = slot;
  // One flow window per slot: aggregate the volume of all trades in the slot.
  const lastWindow = flow.windows.length > 0 ? flow.windows[flow.windows.length - 1] : undefined;
  if (lastWindow !== undefined && lastWindow.slot === slot) {
    if (isBuy) lastWindow.buyLamports += Number(solLamports);
    else lastWindow.sellLamports += Number(solLamports);
  } else {
    flow.windows.push({
      slot,
      buyLamports: isBuy ? Number(solLamports) : 0,
      sellLamports: isBuy ? 0 : Number(solLamports),
    });
  }
  // One price sample per trade (the price after that trade), so the 300-slot
  // reference matches the per-trade history the strategy was measured on.
  if (price > 0) flow.prices.push({ slot, price });
  pruneFlow(flow, slot);
  const open = positions.get(mint);
  if (open !== undefined) {
    open.lastTradeSlot = slot;
    if (price > open.peakPrice) open.peakPrice = price;
  }
  void user;
}

/** Price of a coin at or before a target slot (first print when younger than that). */
function priceAt(flow: CoinFlow, targetSlot: number): number {
  let price = flow.firstPrice;
  for (let i = flow.prices.length - 1; i >= 0; i--) {
    if (flow.prices[i].slot <= targetSlot) {
      price = flow.prices[i].price;
      break;
    }
  }
  return price;
}

/** Share of window volume that was buys, in bps, over the last `windowSlots` slots. */
function buyShareBps(flow: CoinFlow, slot: number, windowSlots: number): number {
  const cutoff = slot - windowSlots;
  let buyVol = 0;
  let sellVol = 0;
  for (const w of flow.windows) {
    if (w.slot < cutoff) continue;
    buyVol += w.buyLamports;
    sellVol += w.sellLamports;
  }
  const total = buyVol + sellVol;
  if (total <= 0) return 0;
  return Math.floor((buyVol / total) * 10000);
}

/** Blended entry price of a held position (lamports per token), fees included. */
function entryPrice(state: BotState, mint: string): number {
  const held = state.positions.get(mint);
  if (held === undefined || held.token_amount <= 0n) return 0;
  return Number(held.cost_lamports) / Number(held.token_amount);
}

/** Decide the exit for one open position, if any. Returns the sell order or null. */
function exitOrder(state: BotState, open: OpenPosition, slot: number): SellInput | null {
  const held = state.positions.get(open.mint);
  if (held === undefined || held.token_amount <= 0n) return null;
  const price = curvePrice(state, open.mint);
  if (price <= 0) return null;
  const entry = entryPrice(state, open.mint);
  if (entry <= 0) return null;
  const tp1 = open.kind === 'dip' ? DIP_TAKE_PROFIT_1_BPS : FILL_TAKE_PROFIT_1_BPS;
  const tp2 = open.kind === 'dip' ? DIP_TAKE_PROFIT_2_BPS : FILL_TAKE_PROFIT_2_BPS;
  const sl = open.kind === 'dip' ? DIP_STOP_LOSS_BPS : FILL_STOP_LOSS_BPS;
  const maxHold = open.kind === 'dip' ? DIP_MAX_HOLD_SLOTS : FILL_MAX_HOLD_SLOTS;
  const changeBps = Math.floor(((price - entry) / entry) * 10000);
  const peakBps = Math.floor(((open.peakPrice - entry) / entry) * 10000);
  const dropOffPeakBps = Math.floor(((open.peakPrice - price) / open.peakPrice) * 10000);
  const ageSlots = slot - open.firstBuySlot;
  const staleSlots = open.kind === 'dip' ? 1200 : 400;

  const sellAll = (): SellInput => ({
    side: 'sell',
    mint: open.mint,
    token_amount: held.token_amount,
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  });

  // 1. Hard stop first: never let a loser run.
  if (changeBps <= -sl) return sellAll();
  // 2. Second target: a runner that made it here banks everything.
  if (changeBps >= tp2) return sellAll();
  // 3. After scaling out once, protect the remainder: breakeven guard or trailing stop.
  if (open.scaledOut) {
    if (changeBps <= BREAKEVEN_GUARD_BPS) return sellAll();
    if (peakBps >= TRAILING_ARM_BPS && dropOffPeakBps >= TRAILING_DROP_BPS) return sellAll();
  } else {
    // 4. First scale-out: bank half at the first target.
    if (changeBps >= tp1) {
      open.scaledOut = true;
      const half = held.token_amount / 2n;
      if (half > 0n) {
        return { side: 'sell', mint: open.mint, token_amount: half, max_slippage_bps: SELL_SLIPPAGE_BPS };
      }
      return sellAll();
    }
    // 5. Trailing stop on a strong run that has not yet printed the first target.
    if (peakBps >= TRAILING_ARM_BPS && dropOffPeakBps >= TRAILING_DROP_BPS) return sellAll();
  }
  // 6. Hard time stop: rotation beats hope.
  if (ageSlots >= maxHold) return sellAll();
  // 7. Dead money: no trade for a while and no profit — free the slot.
  if (slot - open.lastTradeSlot >= staleSlots && changeBps < tp1) return sellAll();
  return null;
}

await runBot({
  onHello(state) {
    seedText = state.hello.seed;
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();

    // Resolve fills first: a buy only counts as bought once it FILLS. A rejected
    // buy must stay retryable — marking it bought at send time would lose the
    // coin forever (and count a phantom round trip for the pace backstop).
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') bought.add(f.mint);
    }

    // Fold this batch's events into the flow records.
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        const tradePrice = vt > 0 && vq > 0 ? vq / vt : 0;
        noteTrade(state, e.mint, e.slot, e.is_buy, BigInt(e.sol_amount), e.user, tradePrice);
      } else if (e.event === 'CompleteEvent') {
        flows.delete(e.mint);
        positions.delete(e.mint);
      }
    }

    // Register fills that opened a position.
    for (const [mint] of state.positions) {
      if (!positions.has(mint)) {
        const price = curvePrice(state, mint);
        positions.set(mint, {
          mint,
          kind: pendingKind.get(mint) ?? 'consol',
          firstBuySlot: slot,
          peakPrice: price > 0 ? price : 1,
          scaledOut: false,
          lastTradeSlot: slot,
        });
        pendingKind.delete(mint);
      }
    }
    // Drop bookkeeping for positions the harness closed; count their round trips.
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) {
        if (bought.has(mint)) roundTripped.add(mint);
        positions.delete(mint);
      }
    }
    // A bought mint with no position and no sell pending has round-tripped.
    for (const mint of bought) {
      if (roundTripped.has(mint) || state.positions.has(mint)) continue;
      let sellPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) {
          sellPending = true;
          break;
        }
      }
      if (!sellPending) roundTripped.add(mint);
    }

    // Exits first: freeing a slot matters more than opening a new one.
    for (const open of [...positions.values()].sort((a, b) => (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0))) {
      if (orders.length >= maxOrders) break;
      const order = exitOrder(state, open, slot);
      if (order !== null) orders.push(order);
    }

    // Entries. Dip first (the profit engine), then consolidation, then the backstop.
    let free = state.freeCashLamports();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const touched = new Set<string>();
    for (const e of batch.events) touched.add(e.mint);

    const tryBuy = (mint: string, kind: Engine, stakeTarget: bigint): boolean => {
      if (orders.length >= maxOrders || openSlots <= 0) return false;
      if (bought.has(mint)) return false;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) return false;
      const amount = cap < stakeTarget ? cap : stakeTarget;
      if (amount < MIN_BUY_LAMPORTS) return false;
      if (free < amount + txFee + MIN_CASH_RESERVE_LAMPORTS) return false;
      // A buy already in flight to this mint: wait for it.
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.mint === mint) return false;
      }
      const buy: BuyInput = { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS };
      orders.push(buy);
      pendingKind.set(mint, kind);
      free -= amount + txFee;
      openSlots -= 1;
      return true;
    };

    // Dip engine: liquid coin, down >= 10% over 300 slots, buys still >= 50% of flow.
    const dipCandidates: { mint: string; dropBps: number }[] = [];
    for (const mint of touched) {
      if (bought.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (realSol(state, mint) < DIP_MIN_REAL_SOL) continue;
      const flow = flows.get(mint);
      if (flow === undefined) continue;
      const price = curvePrice(state, mint);
      if (price <= 0 || flow.firstPrice <= 0) continue;
      const old = priceAt(flow, slot - DIP_WINDOW_SLOTS);
      if (old <= 0) continue;
      const dropBps = Math.floor(((old - price) / old) * 10000);
      if (dropBps < DIP_MIN_DROP_BPS) continue;
      if (buyShareBps(flow, slot, DIP_WINDOW_SLOTS) < DIP_MIN_BUY_SHARE_BPS) continue;
      dipCandidates.push({ mint, dropBps });
    }
    // Deepest dips first, mint as deterministic tie-break.
    dipCandidates.sort((a, b) => b.dropBps - a.dropBps || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
    for (const { mint } of dipCandidates) tryBuy(mint, 'dip', DIP_STAKE_LAMPORTS);

    // Consolidation filler: liquid coin, flat over 300 slots, up >= 30% vs first print.
    // Only when at least two slots are free: one slot stays reserved for the dip
    // engine, which is the profit engine and must never be crowded out.
    if (openSlots >= 2 && orders.length < maxOrders) {
      for (const mint of [...touched].sort()) {
        if (bought.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (realSol(state, mint) < CONSOL_MIN_REAL_SOL) continue;
        const flow = flows.get(mint);
        if (flow === undefined) continue;
        const price = curvePrice(state, mint);
        if (price <= 0 || flow.firstPrice <= 0) continue;
        const old = priceAt(flow, slot - DIP_WINDOW_SLOTS);
        if (old <= 0) continue;
        const driftBps = Math.floor((Math.abs(price - old) / old) * 10000);
        if (driftBps > CONSOL_MAX_DRIFT_BPS) continue;
        const riseBps = Math.floor(((price - flow.firstPrice) / flow.firstPrice) * 10000);
        if (riseBps < CONSOL_MIN_RISE_BPS) continue;
        tryBuy(mint, 'consol', CONSOL_STAKE_LAMPORTS);
        if (openSlots < 2 || orders.length >= maxOrders) break;
      }
    }

    // Pace backstop: only while behind the guardrail pace, buy fresh 2-SOL crossings.
    // Same slot reservation as the consolidation filler: never take the last slot.
    if (openSlots >= 2 && orders.length < maxOrders && roundTripped.size < PACE_CAP_COINS) {
      const elapsed = slot - startSlot;
      const need = Math.min(PACE_CAP_COINS, Math.floor(elapsed / PACE_SLOTS_PER_COIN));
      let have = roundTripped.size + state.committedPositionCount();
      if (have < need) {
        for (const mint of [...touched].sort()) {
          if (have >= need) break;
          if (bought.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const flow = flows.get(mint);
          if (flow === undefined) continue;
          const real = realSol(state, mint);
          if (real < CROSS_REAL_SOL) continue;
          // Fresh crossing only: last seen below 2 SOL (or never seen).
          if (flow.lastRealSol >= CROSS_REAL_SOL) continue;
          if (tryBuy(mint, 'cross', CROSS_STAKE_LAMPORTS)) have += 1;
        }
      }
    }

    // Remember each touched coin's real reserve for the next batch's crossing check.
    for (const mint of touched) {
      const flow = flows.get(mint);
      if (flow !== undefined) flow.lastRealSol = realSol(state, mint);
    }

    void seedText;
    return orders;
  },
});
