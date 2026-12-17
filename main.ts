// Pump.fun 6h paper sprint: momentum-continuation scalper.
//
// Most new curves die; a minority run hard for minutes. The bot only buys a
// coin after other buyers have already proven demand (rising price, buy-
// dominated flow, several distinct buyers, real reserve large enough that
// the 1%-of-reserve order cap allows a meaningful stake), sizes at the cap
// up to a fixed SOL target, and exits mechanically: take-profit, trailing
// stop once in profit, hard stop, stale-flow exit, and a time stop. Fees
// are ~1.25% per side plus a fixed tx fee, so entries demand a move already
// well clear of round-trip cost and exits never wait for a round number.
//
// Guardrails shape the pacing: at least 20 distinct mints must round-trip
// >=0.01 SOL, so entry thresholds loosen progressively if the distinct
// count falls behind the elapsed share of a 6h window, and a coin is not
// re-bought until that quota is safely met. An equity drawdown guard cuts
// stake size after losses instead of martingaling into a bad tape.
import { runBot, type BotState, type Batch, type OrderInput } from "./vendor/makefun-bot.ts";

const SOL = 1_000_000_000;
const TARGET_STAKE = 0.35 * SOL;
const MIN_STAKE = 0.02 * SOL;
const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 3000;
const TAKE_PROFIT = 0.28;
const TRAIL_ARM = 0.10;
const TRAIL_GIVEBACK = 0.09;
const STOP_LOSS = -0.13;
const TIME_STOP_SLOTS = 1800;      // ~12 min at 0.4s slots
const STALE_SLOTS = 350;           // no trades for ~2.3 min while held
const WINDOW_SLOTS = 54_000;       // 6h

interface Coin {
  createdSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  trades: number;
  lastTradeSlot: number;
  // Rolling flow over the last ~400 slots, kept as coarse buckets.
  flow: { slot: number; buySol: number; sellSol: number; buys: number; sells: number }[];
  buyers: Set<string>;
  priceHist: { slot: number; price: number }[];
  exited: boolean;
}

const coins = new Map<string, Coin>();
const entrySlot = new Map<string, number>();
const entryPrice = new Map<string, number>();
const peakHeldPrice = new Map<string, number>();
const soldHalf = new Set<string>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let peakEquity = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function flowStats(c: Coin, slot: number, span: number) {
  let buySol = 0, sellSol = 0, buys = 0, sells = 0;
  for (const f of c.flow) {
    if (slot - f.slot > span) continue;
    buySol += f.buySol; sellSol += f.sellSol; buys += f.buys; sells += f.sells;
  }
  return { buySol, sellSol, buys, sells };
}

function priceAgo(c: Coin, slot: number, span: number): number {
  let best = c.firstPrice;
  for (const h of c.priceHist) {
    if (h.slot <= slot - span) best = h.price;
    else break;
  }
  return best;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const slot = batch.slot;

  for (const f of batch.fills) {
    if (f.side === "sell" && f.status === "filled" && !f.client_id.startsWith("_")) {
      // A filled sell on a coin we bought completes a round trip (full exit
      // is the norm; a half-sale still leaves the rest to finish it).
      if (!state.positions.has(f.mint)) roundTripped.add(f.mint);
    }
  }

  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      coins.set(e.mint, {
        createdSlot: e.slot, firstPrice: p, price: p, peakPrice: p, trades: 0,
        lastTradeSlot: e.slot, flow: [], buyers: new Set(),
        priceHist: [{ slot: e.slot, price: p }], exited: false,
      });
    } else if (e.event === "TradeEvent") {
      let c = coins.get(e.mint);
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (!c) {
        c = {
          createdSlot: e.slot, firstPrice: p, price: p, peakPrice: p, trades: 0,
          lastTradeSlot: e.slot, flow: [], buyers: new Set(),
          priceHist: [{ slot: e.slot, price: p }], exited: false,
        };
        coins.set(e.mint, c);
      }
      c.price = p;
      c.peakPrice = Math.max(c.peakPrice, p);
      c.trades++;
      c.lastTradeSlot = e.slot;
      const sol = Number(BigInt(e.quote_amount));
      const last = c.flow[c.flow.length - 1];
      if (last && e.slot - last.slot < 25) {
        if (e.is_buy) { last.buySol += sol; last.buys++; } else { last.sellSol += sol; last.sells++; }
      } else {
        c.flow.push({
          slot: e.slot,
          buySol: e.is_buy ? sol : 0, sellSol: e.is_buy ? 0 : sol,
          buys: e.is_buy ? 1 : 0, sells: e.is_buy ? 0 : 1,
        });
      }
      while (c.flow.length > 0 && slot - c.flow[0].slot > 1200) c.flow.shift();
      if (e.is_buy && c.buyers.size < 64) c.buyers.add(e.user);
      const lh = c.priceHist[c.priceHist.length - 1];
      if (!lh || e.slot - lh.slot >= 25) {
        c.priceHist.push({ slot: e.slot, price: p });
        while (c.priceHist.length > 0 && slot - c.priceHist[0].slot > 2400) c.priceHist.shift();
      }
    }
  }

  const orders: OrderInput[] = [];
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- exits -------------------------------------------------------------
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    const c = coins.get(mint);
    if (!curve || curve.complete || pendingMints.has(mint)) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const value = Number(pos.token_amount) * price;
    const pnl = pos.cost_lamports > 0n ? value / Number(pos.cost_lamports) - 1 : 0;
    const peak = Math.max(peakHeldPrice.get(mint) ?? price, price);
    peakHeldPrice.set(mint, peak);
    const entry = entryPrice.get(mint) ?? price;
    const heldSlots = slot - (entrySlot.get(mint) ?? slot);
    const stale = c !== undefined && slot - c.lastTradeSlot > STALE_SLOTS;

    const hardStop = pnl <= STOP_LOSS;
    const trail = peak / entry - 1 >= TRAIL_ARM && price <= peak * (1 - TRAIL_GIVEBACK);
    const timeStop = heldSlots > TIME_STOP_SLOTS && pnl < 0.05;
    const deadFlow = stale && pnl < 0.08;
    if (hardStop || trail || timeStop || deadFlow || pnl >= TAKE_PROFIT) {
      orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      if (c) c.exited = true;
      peakHeldPrice.delete(mint);
      soldHalf.delete(mint);
      continue;
    }
    // Bank half on a strong pop, let the rest ride the trailing stop.
    if (pnl >= 0.18 && !soldHalf.has(mint) && pos.token_amount > 2n) {
      orders.push({ side: "sell", mint, token_amount: pos.token_amount / 2n, max_slippage_bps: SELL_SLIP_BPS });
      soldHalf.add(mint);
    }
  }

  // ---- entries -----------------------------------------------------------
  const caps = state.hello.caps;
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  // Positions we just ordered sold still count until fills land; that is
  // fine -- entries simply wait a batch or two.
  if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) return orders;

  // Equity / drawdown guard (positions marked at curve price).
  let equity = Number(state.cash);
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve) equity += Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? equity / peakEquity - 1 : 0;
  const stakeScale = drawdown <= -0.18 ? 0.4 : drawdown <= -0.10 ? 0.65 : 1;

  // Pacing for the 20-distinct-mint guardrail.
  const elapsedFrac = Math.min(1, Math.max(0, (slot - firstSlot) / WINDOW_SLOTS));
  const distinctDone = roundTripped.size + state.positions.size;
  const behind = distinctDone < 20 * elapsedFrac - 2;
  const desperate = distinctDone < 20 && elapsedFrac > 0.75;

  const free = Number(state.freeCashLamports());
  const tx = Number(state.txFeeLamports());
  let budget = free;

  // Candidate scan: only coins touched recently can pass the flow tests.
  interface Cand { mint: string; score: number; stake: number }
  const cands: Cand[] = [];
  for (const [mint, c] of coins) {
    if (c.exited && distinctDone < 26) continue;
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const age = slot - c.createdSlot;
    if (age < 15 || age > 6000) continue;
    if (slot - c.lastTradeSlot > 120) continue;
    const realReserve = Number(curve.real_quote_reserves);
    if (realReserve < 2 * SOL || realReserve > 72 * SOL) continue;
    const cap = Number(state.maxBuyLamports(mint));
    const stake = Math.min(cap, TARGET_STAKE * stakeScale);
    if (stake < MIN_STAKE) continue;
    if (c.trades < (desperate ? 6 : 12)) continue;
    if (c.buyers.size < (desperate ? 4 : 7)) continue;

    const flow = flowStats(c, slot, 400);
    const flowTotal = flow.buySol + flow.sellSol;
    if (flowTotal < 0.8 * SOL) continue;
    const buyShare = flow.buySol / flowTotal;
    const recentRet = c.price / Math.max(priceAgo(c, slot, 200), 1e-18) - 1;
    const sinceBirth = c.price / Math.max(c.firstPrice, 1e-18) - 1;
    const offPeak = c.price / Math.max(c.peakPrice, 1e-18) - 1;

    const minBuyShare = desperate ? 0.55 : behind ? 0.60 : 0.66;
    const minRecent = desperate ? 0.01 : behind ? 0.03 : 0.06;
    if (buyShare < minBuyShare) continue;
    if (recentRet < minRecent) continue;
    if (sinceBirth < 0.15 || sinceBirth > 6) continue;   // proven, not already parabolic
    if (offPeak < -0.18) continue;                        // not catching a dump

    const score =
      Math.min(recentRet, 0.6) * 2 +
      (buyShare - 0.5) * 1.2 +
      Math.min(flowTotal / (8 * SOL), 1) * 0.5 +
      Math.min(c.buyers.size / 30, 1) * 0.3 -
      Math.max(0, -offPeak - 0.05);
    cands.push({ mint, score, stake });
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const cand of cands) {
    if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
    const stake = Math.floor(cand.stake);
    if (budget < stake + tx) continue;
    orders.push({ side: "buy", mint: cand.mint, quote_lamports: BigInt(stake), max_slippage_bps: BUY_SLIP_BPS });
    const c = coins.get(cand.mint);
    if (c) { entryPrice.set(cand.mint, c.price); }
    entrySlot.set(cand.mint, slot);
    peakHeldPrice.delete(cand.mint);
    budget -= stake + tx;
    slotsFree--;
  }
  return orders;
}

await runBot({ onBatch });
