// Pump.fun 6h paper sprint: small-stake, one-shot momentum entries.
//
// Replay data is unforgiving: most curves dump, fills land 2 slots after the
// decision (so chasing a vertical move means buying the top), and round-trip
// fees are ~2.5% plus tx fees. The bot therefore trades like a lottery with
// discipline rather than a scalper:
//   * one entry per mint, ever -- no re-buying a coin that already failed;
//   * small stakes (capped by the 1%-of-real-reserve order limit anyway),
//     so a long losing streak costs little and one runner can pay for many;
//   * entry only after demand is proven (real reserve 3-12 SOL, several
//     distinct buyers, buy-dominated flow) but before the move is vertical
//     (price still within ~2.5x of birth, recent return not parabolic);
//   * tight buy slippage: if the price ran away during the 2-slot latency,
//     the order is rejected for free instead of filled at the top;
//   * exits let winners run (take-profit +60%, wide trailing stop) while
//     cutting losers (-22% stop, time stop, stale-flow exit).
// Entry thresholds loosen only if the 20-distinct-mint guardrail falls
// behind the elapsed share of the window, and stake size shrinks after
// equity drawdowns instead of martingaling.
import { runBot, type BotState, type Batch, type OrderInput } from "./vendor/makefun-bot.ts";

const SOL = 1_000_000_000;
const TARGET_STAKE = 0.04 * SOL;
const MIN_STAKE = 0.02 * SOL;
const BUY_SLIP_BPS = 400;
const SELL_SLIP_BPS = 2500;
const TAKE_PROFIT = 0.35;
const TRAIL_ARM = 0.15;
const TRAIL_GIVEBACK = 0.10;
const STOP_LOSS = -0.18;
const TIME_STOP_SLOTS = 2700;      // ~18 min at 0.4s slots
const STALE_SLOTS = 600;
const WINDOW_SLOTS = 54_000;       // 6h

interface Coin {
  createdSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  trades: number;
  lastTradeSlot: number;
  flow: { slot: number; buySol: number; sellSol: number }[];
  buyers: Set<string>;
  priceHist: { slot: number; price: number }[];
  bought: boolean;
}

const coins = new Map<string, Coin>();
const entrySlot = new Map<string, number>();
const entryPrice = new Map<string, number>();
const peakHeldPrice = new Map<string, number>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let peakEquity = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function flowStats(c: Coin, slot: number, span: number) {
  let buySol = 0, sellSol = 0;
  for (const f of c.flow) {
    if (slot - f.slot > span) continue;
    buySol += f.buySol; sellSol += f.sellSol;
  }
  return { buySol, sellSol };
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
    // A rejected buy (e.g. slippage) never happened: the coin may be retried
    // at the new price. A filled buy is one-shot.
    if (f.side === "buy" && f.status === "rejected") {
      const c = coins.get(f.mint);
      if (c) c.bought = false;
    }
    if (f.side === "sell" && f.status === "filled" && !f.client_id.startsWith("_")
        && !state.positions.has(f.mint)) {
      roundTripped.add(f.mint);
    }
  }

  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      coins.set(e.mint, {
        createdSlot: e.slot, firstPrice: p, price: p, peakPrice: p, trades: 0,
        lastTradeSlot: e.slot, flow: [], buyers: new Set(),
        priceHist: [{ slot: e.slot, price: p }], bought: false,
      });
    } else if (e.event === "TradeEvent") {
      let c = coins.get(e.mint);
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (!c) {
        c = {
          createdSlot: e.slot, firstPrice: p, price: p, peakPrice: p, trades: 0,
          lastTradeSlot: e.slot, flow: [], buyers: new Set(),
          priceHist: [{ slot: e.slot, price: p }], bought: false,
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
        if (e.is_buy) last.buySol += sol; else last.sellSol += sol;
      } else {
        c.flow.push({ slot: e.slot, buySol: e.is_buy ? sol : 0, sellSol: e.is_buy ? 0 : sol });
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
    const timeStop = heldSlots > TIME_STOP_SLOTS && pnl < 0;
    if (hardStop || trail || timeStop || stale || pnl >= TAKE_PROFIT) {
      orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      peakHeldPrice.delete(mint);
    }
  }

  // ---- entries -----------------------------------------------------------
  const caps = state.hello.caps;
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) return orders;

  let equity = Number(state.cash);
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve) equity += Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? equity / peakEquity - 1 : 0;
  const stakeScale = drawdown <= -0.06 ? 0.5 : drawdown <= -0.03 ? 0.75 : 1;

  const elapsedFrac = Math.min(1, Math.max(0, (slot - firstSlot) / WINDOW_SLOTS));
  const distinctDone = roundTripped.size + state.positions.size;
  const behind = distinctDone < 20 * elapsedFrac - 2;
  const desperate = distinctDone < 20 && elapsedFrac > 0.7;

  const tx = Number(state.txFeeLamports());
  let budget = Number(state.freeCashLamports());

  interface Cand { mint: string; score: number; stake: number }
  const cands: Cand[] = [];
  for (const [mint, c] of coins) {
    if (c.bought) continue;
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const age = slot - c.createdSlot;
    if (age < 10 || age > (desperate ? 9000 : 3000)) continue;
    if (slot - c.lastTradeSlot > 100) continue;
    const realReserve = Number(curve.real_quote_reserves);
    const minReal = desperate ? 2 * SOL : 3 * SOL;
    if (realReserve < minReal || realReserve > (desperate ? 20 : 9) * SOL) continue;
    const cap = Number(state.maxBuyLamports(mint));
    const stake = Math.min(cap, TARGET_STAKE * stakeScale);
    if (stake < MIN_STAKE) continue;
    if (c.trades < 8) continue;
    if (c.buyers.size < (desperate ? 3 : behind ? 5 : 8)) continue;

    const flow = flowStats(c, slot, 400);
    const flowTotal = flow.buySol + flow.sellSol;
    if (flowTotal < 0.5 * SOL) continue;
    const buyShare = flow.buySol / flowTotal;
    if (buyShare < (desperate ? 0.5 : behind ? 0.55 : 0.65)) continue;
    const recentRet = c.price / Math.max(priceAgo(c, slot, 200), 1e-18) - 1;
    if (recentRet < (desperate ? -0.15 : -0.05) || recentRet > (desperate ? 0.4 : 0.22)) continue;
    const sinceBirth = c.price / Math.max(c.firstPrice, 1e-18) - 1;
    if (sinceBirth < -0.1 || sinceBirth > (desperate ? 2.0 : 1.0)) continue;
    const offPeak = c.price / Math.max(c.peakPrice, 1e-18) - 1;
    if (offPeak < -0.35) continue;

    const score = buyShare + Math.min(flowTotal / (4 * SOL), 1) * 0.5
      + Math.min(c.buyers.size / 20, 1) * 0.3 - Math.abs(recentRet);
    cands.push({ mint, score, stake });
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const cand of cands) {
    if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
    const stake = Math.floor(cand.stake);
    if (budget < stake + tx) continue;
    orders.push({ side: "buy", mint: cand.mint, quote_lamports: BigInt(stake), max_slippage_bps: BUY_SLIP_BPS });
    const c = coins.get(cand.mint);
    if (c) { c.bought = true; entryPrice.set(cand.mint, c.price); }
    entrySlot.set(cand.mint, slot);
    peakHeldPrice.delete(cand.mint);
    budget -= stake + tx;
    slotsFree--;
  }
  return orders;
}

await runBot({ onBatch });
