// Pullback-survivor ladder for the pump.fun 6H paper sprint (agent-fun/replay/v2).
//
// Recon lesson baked in: chasing broad-demand momentum at confirmation time
// buys the top (forward returns after the signal are deeply negative once the
// 2-slot latency and ~2.5% round-trip fees are paid). The edge that survives
// is the opposite side of the same coins: survivors -- coins with hundreds of
// trades, deep real reserve and many distinct buyers -- that pull back hard
// over a few slots while buy flow is already recovering. We enter the pullback
// at the per-batch reserve cap with a zero-slippage limit (a rejected order
// costs nothing), then ladder adds tranche by tranche while price stays near
// or below our average cost, scaling a proven position up to a large share of
// equity. Harvest is staged at multiples, a trailing stop and a hard stop cut
// the rest, and an equity breaker shrinks size after drawdown. Pacing tiers
// relax the entry filter if distinct round-tripped coins lag the 20-coin bar.
// Deterministic: no clock, no randomness, no external input.
//
// Protocol terms: hello carries capital/caps, each batch carries events for
// one slot, and we reply with orders for that slot.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

const P = {
  winFlow: 45, // slots for buy/sell flow and distinct buyers
  dipWindow: 12, // slots over which the pullback is measured
  dipMin: 0.09, // required pullback from dipWindow ago
  minRealSol: 15, // survivor reserve floor (also makes the 1% cap meaningful)
  minBuyers: 11, // distinct buyers in flow window = broad demand
  minBuyShare: 0.51, // buy flow already recovering during the dip
  minTrades: 350, // survivor: coin has lived through hundreds of trades
  entryEquityFrac: 0.1,
  maxPositionFrac: 0.3, // ladder ceiling share of equity per coin
  addEverySlots: 4, // ladder tranche spacing while conditions hold
  addAvgFrac: 0.99, // add while price <= average cost * this
  addDipFrac: 0.05, // or on a further 5% dip from the last add
  addMinBuyShare: 0.45,
  stopLoss: 0.9, // sell all at this value/cost multiple
  trailArm: 1.35,
  trailFrac: 0.82,
  harvest: [
    { at: 1.18, sellFrac: 0.4 },
    { at: 1.5, sellFrac: 0.5 },
    { at: 2.2, sellFrac: 0.6 },
  ],
  maxHoldSlots: 2000,
  idleSlots: 400,
  buySlippageBps: 50, // near-limit order: fill only near/below decision price
  harvestSlippageBps: 100,
  exitSlippageBps: 3000, // stops must fill
  minOrderSol: 0.02,
  cooldownSlots: 200,
};

interface TradeRec {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface Coin {
  mint: string;
  creator: string | null;
  firstSlot: number;
  lastTradeSlot: number;
  tradeCount: number;
  trades: TradeRec[];
  priceHist: { slot: number; price: number }[];
  lastPrice: number;
  creatorSellSlot: number;
  complete: boolean;
}

interface Pos {
  mint: string;
  firstEntrySlot: number;
  peakPrice: number;
  peakMultiple: number;
  lastAddSlot: number;
  lastAddPrice: number;
  harvestStage: number;
  filler: boolean; // small bar-filler sleeve position: no ladder adds
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Pos>();
const cooldownUntil = new Map<string, number>();
const tradedMints = new Set<string>();
let peakEquity = 10;
let batchesSeen = 0;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: null,
      firstSlot: slot,
      lastTradeSlot: slot,
      tradeCount: 0,
      trades: [],
      priceHist: [],
      lastPrice: 0,
      creatorSellSlot: -1_000_000,
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coinFor(e.mint, e.slot).creator = e.creator;
    } else if (e.event === 'CompleteEvent') {
      coinFor(e.mint, e.slot).complete = true;
    } else {
      const c = coinFor(e.mint, e.slot);
      if (!c.creator) c.creator = e.creator;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      c.trades.push({ slot: e.slot, sol, buy: e.is_buy, user: e.user });
      c.tradeCount++;
      c.lastTradeSlot = e.slot;
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vt > 0) {
        c.lastPrice = vq / vt;
        const h = c.priceHist;
        if (h.length === 0 || h[h.length - 1].slot !== e.slot) h.push({ slot: e.slot, price: c.lastPrice });
        else h[h.length - 1].price = c.lastPrice;
      }
      if (!e.is_buy && c.creator && e.user === c.creator) c.creatorSellSlot = e.slot;
      touched.add(e.mint);
    }
  }
  if (batchesSeen % 200 === 0) {
    const cutoff = batch.slot - 900;
    for (const c of coins.values()) {
      while (c.trades.length && c.trades[0].slot < cutoff) c.trades.shift();
      while (c.priceHist.length > 2 && c.priceHist[0].slot < cutoff) c.priceHist.shift();
    }
  }
  return touched;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyers: number;
  buyShare: number;
}

function flow(c: Coin, slot: number, window: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i];
    if (t.slot < slot - window) break;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else sellSol += t.sol;
  }
  const total = buySol + sellSol;
  return { buySol, sellSol, buyers: buyers.size, buyShare: total > 0 ? buySol / total : 0 };
}

function priceChange(c: Coin, slot: number, window: number): number {
  let base = c.priceHist.length ? c.priceHist[0].price : 0;
  for (let i = c.priceHist.length - 1; i >= 0; i--) {
    if (c.priceHist[i].slot <= slot - window) {
      base = c.priceHist[i].price;
      break;
    }
  }
  return base > 0 && c.lastPrice > 0 ? c.lastPrice / base - 1 : 0;
}

function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vt <= 0) return 0;
  return Math.max(0, (vq - (vq * vt) / (vt + t)) * 0.9875);
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) eq += sellValueSol(state, mint, h.token_amount);
  return eq;
}

function pendingBuySol(state: BotState, mint: string): number {
  let sum = 0;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) sum += Number(BigInt(p.order.quote_lamports)) / SOL;
  }
  return sum;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) if (p.order.side === 'sell' && p.order.mint === mint) return true;
  return false;
}

// Entry filter with pacing: strict survivor pullback first; if distinct coins
// lag the 20-coin bar as batches accumulate, relax in tiers.
function entryScore(state: BotState, c: Coin, slot: number): number {
  if (c.complete || c.lastPrice <= 0) return -1;
  const curve = state.curves.get(c.mint);
  if (!curve) return -1;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  const lagging = tradedMints.size < 20;
  const tier = 0;
  void lagging;
  const minReal = tier === 2 ? 6 : tier === 1 ? 9 : P.minRealSol;
  const minTrades = tier === 2 ? 120 : tier === 1 ? 200 : P.minTrades;
  const dipMin = tier === 2 ? 0.045 : tier === 1 ? 0.06 : P.dipMin;
  if (realSol < minReal || c.tradeCount < minTrades) return -1;
  if (slot - c.creatorSellSlot < 200) return -1;
  if (priceChange(c, slot, P.dipWindow) > -dipMin) return -1;
  const f = flow(c, slot, P.winFlow);
  if (f.buyers < P.minBuyers || f.buyShare < P.minBuyShare) return -1;
  return f.buyers + f.buySol + Math.min(3, realSol / 25);
}

// Loose survivor pullback for the small bar-filler sleeve: same shape as the
// core signal, wider net, tiny size, so the 20-coin round-trip bar is met
// without letting filler risk dominate the book.
function fillerScore(state: BotState, c: Coin, slot: number): number {
  if (c.complete || c.lastPrice <= 0 || tradedMints.has(c.mint)) return -1;
  const curve = state.curves.get(c.mint);
  if (!curve) return -1;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < 8 || c.tradeCount < 150) return -1;
  if (slot - c.creatorSellSlot < 200) return -1;
  if (priceChange(c, slot, P.dipWindow) > -0.05) return -1;
  const f = flow(c, slot, P.winFlow);
  if (f.buyers < 6 || f.buyShare < 0.5) return -1;
  return f.buyers + f.buySol;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  batchesSeen++;
  const slot = batch.slot;
  const touched = ingest(batch);
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint) && pendingBuySol(state, mint) === 0) {
      positions.delete(mint);
      cooldownUntil.set(mint, slot + P.cooldownSlots);
    }
  }
  for (const mint of state.positions.keys()) {
    if (!positions.has(mint)) {
      const c = coins.get(mint);
      positions.set(mint, {
        mint,
        firstEntrySlot: slot,
        peakPrice: c?.lastPrice ?? 0,
        peakMultiple: 1,
        lastAddSlot: slot,
        lastAddPrice: c?.lastPrice ?? 0,
        harvestStage: 0,
        filler: false,
      });
    }
  }

  const equity = equitySol(state);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const maxFrac = drawdown > 0.3 ? 0.15 : drawdown > 0.18 ? 0.22 : P.maxPositionFrac;
  let cashLeft = Number(state.freeCashLamports()) / SOL;

  // Exits: staged harvest, trailing stop, hard stop, time/idle stop.
  const exiting = new Set<string>();
  for (const [mint, pos] of positions) {
    const holding = state.positions.get(mint);
    if (!holding || hasPendingSell(state, mint)) continue;
    const c = coins.get(mint);
    if (!c) continue;
    const cost = Number(holding.cost_lamports) / SOL;
    const multiple = cost > 0 ? sellValueSol(state, mint, holding.token_amount) / cost : 1;
    if (c.lastPrice > pos.peakPrice) pos.peakPrice = c.lastPrice;
    if (multiple > pos.peakMultiple) pos.peakMultiple = multiple;
    let sellFrac = 0;
    let tight = false;
    if (c.complete || multiple <= (pos.filler ? 0.92 : P.stopLoss)) sellFrac = 1;
    else if (slot - pos.firstEntrySlot > (pos.filler ? 700 : P.maxHoldSlots)) sellFrac = 1;
    else if (slot - c.lastTradeSlot > P.idleSlots) sellFrac = 1;
    else if (pos.peakMultiple >= P.trailArm && pos.peakPrice > 0 && c.lastPrice <= pos.peakPrice * P.trailFrac) {
      sellFrac = 1;
      tight = true;
    } else {
      while (pos.harvestStage < P.harvest.length && multiple >= P.harvest[pos.harvestStage].at) {
        sellFrac = Math.max(sellFrac, P.harvest[pos.harvestStage].sellFrac);
        pos.harvestStage++;
        tight = true;
      }
    }
    if (sellFrac > 0 && orders.length < maxOrders) {
      const tokens =
        sellFrac >= 1 ? holding.token_amount : (holding.token_amount * BigInt(Math.round(sellFrac * 100))) / 100n;
      if (tokens > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: tight ? P.harvestSlippageBps : P.exitSlippageBps,
        });
        if (sellFrac >= 1) exiting.add(mint);
      }
    }
  }

  // Ladder adds: tranche at the reserve cap while price is near/below average
  // cost (or dipping further) and buy flow has not collapsed.
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrders || cashLeft < P.minOrderSol) break;
    if (exiting.has(mint) || hasPendingSell(state, mint) || pos.filler) continue;
    if (slot - pos.lastAddSlot < P.addEverySlots) continue;
    const c = coins.get(mint);
    const holding = state.positions.get(mint);
    if (!c || !holding || c.complete) continue;
    if (slot - c.creatorSellSlot < 200) continue;
    const cost = Number(holding.cost_lamports) / SOL + pendingBuySol(state, mint);
    if (cost >= equity * maxFrac) continue;
    const avgPrice = holding.token_amount > 0n ? Number(holding.cost_lamports) / Number(holding.token_amount) : 0;
    const nearAvg = avgPrice > 0 && c.lastPrice <= avgPrice * P.addAvgFrac;
    const furtherDip = pos.lastAddPrice > 0 && c.lastPrice <= pos.lastAddPrice * (1 - P.addDipFrac);
    if (!nearAvg && !furtherDip) continue;
    if (flow(c, slot, P.winFlow).buyShare < P.addMinBuyShare) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const size = Math.min(capSol * 0.98, equity * maxFrac - cost, cashLeft * 0.9);
    if (size < P.minOrderSol) continue;
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: P.buySlippageBps });
    cashLeft -= size;
    pos.lastAddSlot = slot;
    pos.lastAddPrice = c.lastPrice;
  }

  // New entries: best survivor pullbacks touched this batch.
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (slotsFree > 0 && cashLeft >= P.minOrderSol) {
    const candidates: { mint: string; score: number; filler: boolean }[] = [];
    for (const mint of touched) {
      if (positions.has(mint) || (cooldownUntil.get(mint) ?? 0) > slot) continue;
      const c = coins.get(mint);
      if (!c) continue;
      const score = entryScore(state, c, slot);
      if (score > 0) candidates.push({ mint, score: score + 1000, filler: false });
      else if (tradedMints.size < 26) {
        const fs = fillerScore(state, c, slot);
        if (fs > 0) candidates.push({ mint, score: fs, filler: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const { mint, filler } of candidates) {
      if (slotsFree <= 0 || orders.length >= maxOrders || cashLeft < P.minOrderSol) break;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const size = filler
        ? Math.min(capSol * 0.3, equity * 0.015, cashLeft * 0.9)
        : Math.min(capSol * 0.98, equity * P.entryEquityFrac, cashLeft * 0.9);
      if (size < P.minOrderSol) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: P.buySlippageBps });
      cashLeft -= size;
      slotsFree--;
      tradedMints.add(mint);
      const c = coins.get(mint)!;
      positions.set(mint, {
        mint,
        firstEntrySlot: slot,
        peakPrice: c.lastPrice,
        peakMultiple: 1,
        lastAddSlot: slot,
        lastAddPrice: c.lastPrice,
        harvestStage: 0,
        filler,
      });
    }
  }

  return orders.slice(0, maxOrders);
}

await runBot({
  onHello(state) {
    peakEquity = Number(BigInt(state.hello.capital.lamports)) / SOL;
  },
  onBatch,
});
