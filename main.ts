// Pump.fun Paper Sprint bot — "confirmed momentum, fast exit, small stakes".
//
// Idea, in one line: in a six-hour memecoin replay most coins die, so only buy a coin after
// other buyers have already proven demand (rising price, rising real SOL reserve, buy-heavy
// flow, several distinct buyers), stake a capped slice of the 10 SOL bank, and leave quickly
// when momentum breaks. Survival first: hard stop, trailing stop, time stop, a portfolio
// drawdown kill switch, one entry per coin ever, at most five open positions.
//
// Everything is deterministic: decisions depend only on hello/batch/fills from the harness.
// No clock, no environment, no randomness, no network.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- risk knobs -------------------------------------------------------------
// Tuned on the kit's dev window with an offline simulator, then checked per 6-hour quarter
// (the final's length): the take-profit is deliberately small (+40%) because pump.fun
// momentum usually round-trips, and the entry pace adapts so the 20-coin guardrail bar is
// met inside six hours even when strict signals are scarce.
const BASE_STAKE_SOL = 0.4; // per position, before the reserve cap and drawdown scaling
const MIN_STAKE_SOL = 0.04; // below this the trade is not worth its fees/slippage
const MAX_POSITIONS = 5; // hello.caps.max_open_positions, mirrored for clarity
const HARD_STOP = -0.14; // sell everything at -14% mark-to-market vs cost
const TRAIL_ARM = 0.25; // trailing stop arms once up +25%
const TRAIL_GIVEBACK = 0.1; // then sell if value falls 10% below its peak
const TAKE_PROFIT = 0.4; // sell everything at +40%: bank momentum before it round-trips
const TIME_STOP_SEC = 40 * 60; // held this long without holding above -5% => exit
const MAX_HOLD_SEC = 60 * 60; // absolute cap on holding time
const STALE_SEC = 6 * 60; // no trade on the coin for this long => exit while we still can
const KILL_DRAWDOWN = 0.1; // equity 10% below its peak => no new entries (after the bar is met)
const BAR_COINS = 20; // guardrail: round trips on at least this many distinct coins
const PACE_TARGET = 30; // entries wanted by hour six (bar plus buffer), ~5 per hour

// ---- entry knobs (strict tier; looser tiers below only fire when behind pace) ----
const MIN_REAL_RESERVE_SOL = 4; // real SOL in the curve: below this it is too illiquid
const MAX_REAL_RESERVE_SOL = 40; // above this the easy multiple is usually gone
const MIN_TRADES = 25; // proven activity, not a one-wallet pump
const MIN_BUYERS = 20; // distinct buyers seen
const MOMENTUM_WINDOW_SEC = 180; // price must be up over this lookback...
const MIN_MOMENTUM = 0.1; // ...by at least +10%
const MAX_MOMENTUM = 0.8; // but not already vertical in the window (chasing the top)
const MIN_FLOW_RATIO = 1.8; // recent buy SOL / recent sell SOL
const FLOW_WINDOW_SEC = 180;
const MIN_RECENT_TRADES = 16; // trades inside the flow window

interface Tier {
  minReserve: number;
  maxReserve: number;
  minTrades: number;
  minBuyers: number;
  minMomentum: number;
  maxMomentum: number;
  flowRatio: number;
  minRecent: number;
  stake: number;
}

// Behind pace, evidence requirements and stake both step down: a smaller, looser trade that
// keeps the 20-coin bar alive beats a strict signal that never fires in six hours.
const TIERS: Tier[] = [
  {
    minReserve: MIN_REAL_RESERVE_SOL, maxReserve: MAX_REAL_RESERVE_SOL, minTrades: MIN_TRADES,
    minBuyers: MIN_BUYERS, minMomentum: MIN_MOMENTUM, maxMomentum: MAX_MOMENTUM,
    flowRatio: MIN_FLOW_RATIO, minRecent: MIN_RECENT_TRADES, stake: BASE_STAKE_SOL,
  },
  {
    minReserve: 3, maxReserve: 70, minTrades: 12, minBuyers: 8, minMomentum: 0.05,
    maxMomentum: 1.2, flowRatio: 1.4, minRecent: 8, stake: 0.25,
  },
  {
    minReserve: 2, maxReserve: 70, minTrades: 6, minBuyers: 4, minMomentum: 0,
    maxMomentum: 1.6, flowRatio: 1.1, minRecent: 4, stake: 0.12,
  },
  {
    minReserve: 1.5, maxReserve: 100, minTrades: 3, minBuyers: 2, minMomentum: -0.1,
    maxMomentum: 9, flowRatio: 0.9, minRecent: 2, stake: 0.05,
  },
];

interface Coin {
  mint: string;
  firstPrice: number;
  price: number;
  realReserveSol: number;
  trades: number;
  buyers: Set<string>;
  creator: string | null;
  creatorSold: boolean;
  complete: boolean;
  lastTradeAt: number; // event timestamp, seconds
  history: { t: number; price: number }[]; // sparse price samples for momentum
  flow: { t: number; buySol: number; sellSol: number }[]; // recent flow buckets
  entered: boolean; // we already bought this coin once: never again
  pendingSince: number | null; // slot of our in-flight order on this coin
}

interface Held {
  entryAt: number; // event timestamp of first fill / first sighting while held
  peakValueSol: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>(); // coins with a filled buy and a filled sell
const bought = new Set<string>();
let peakEquitySol = 10;
let nowSec = 0;
let startSec = 0; // first event timestamp seen: pace is measured from here

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      firstPrice: 0,
      price: 0,
      realReserveSol: 0,
      trades: 0,
      buyers: new Set(),
      creator: null,
      creatorSold: false,
      complete: false,
      lastTradeAt: 0,
      history: [],
      flow: [],
      entered: false,
      pendingSince: null,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

// Approximate SOL received for selling `tokens` into the curve: constant-product on the
// virtual reserves, minus a fee haircut. Good enough for stop decisions.
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tk = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  const gross = vq - (vq * vt) / (vt + tk);
  return (gross / SOL) * 0.985;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) eq += sellValueSol(state, mint, pos.token_amount);
  return eq;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    const t = Number(e.timestamp);
    if (startSec === 0) startSec = t;
    if (t > nowSec) nowSec = t;
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint);
      c.creator = e.creator;
      c.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.price = c.firstPrice;
      c.lastTradeAt = t;
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (c.firstPrice === 0) c.firstPrice = price;
      c.price = price;
      c.realReserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      c.trades += 1;
      c.lastTradeAt = t;
      const solAmt = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) c.buyers.add(e.user);
      if (c.creator !== null && e.user === c.creator && !e.is_buy) c.creatorSold = true;
      // Sparse history: one sample per ~15s of event time is plenty for a 3-minute lookback.
      const lastSample = c.history[c.history.length - 1];
      if (!lastSample || t - lastSample.t >= 15) c.history.push({ t, price });
      while (c.history.length > 0 && t - c.history[0].t > MOMENTUM_WINDOW_SEC + 120) c.history.shift();
      c.flow.push({ t, buySol: e.is_buy ? solAmt : 0, sellSol: e.is_buy ? 0 : solAmt });
      while (c.flow.length > 0 && t - c.flow[0].t > FLOW_WINDOW_SEC) c.flow.shift();
    } else {
      coinFor(e.mint).complete = true;
    }
  }
  for (const f of batch.fills) {
    const c = coins.get(f.mint);
    if (c) c.pendingSince = null;
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      bought.add(f.mint);
      if (!held.has(f.mint)) held.set(f.mint, { entryAt: nowSec, peakValueSol: 0, selling: false });
    } else {
      if (bought.has(f.mint)) roundTripped.add(f.mint);
      held.delete(f.mint);
    }
  }
}

function momentum(c: Coin): number | null {
  // Price change vs the oldest sample still inside the lookback window.
  let ref: { t: number; price: number } | null = null;
  for (const s of c.history) {
    if (nowSec - s.t <= MOMENTUM_WINDOW_SEC) {
      ref = s;
      break;
    }
  }
  if (!ref || ref.price <= 0 || nowSec - ref.t < 45) return null; // need some elapsed time
  return c.price / ref.price - 1;
}

function flowStats(c: Coin): { ratio: number; trades: number } {
  let buy = 0;
  let sell = 0;
  for (const f of c.flow) {
    buy += f.buySol;
    sell += f.sellSol;
  }
  return { ratio: buy / Math.max(sell, 0.01), trades: c.flow.length };
}

function entrySignal(c: Coin, tier: Tier): boolean {
  if (c.entered || c.complete || c.creatorSold) return false;
  if (c.realReserveSol < tier.minReserve || c.realReserveSol > tier.maxReserve) return false;
  if (c.trades < tier.minTrades || c.buyers.size < tier.minBuyers) return false;
  if (nowSec - c.lastTradeAt > 60) return false; // must be trading right now
  const mom = momentum(c);
  if (mom === null || mom < tier.minMomentum || mom > tier.maxMomentum) return false;
  const flow = flowStats(c);
  if (flow.trades < tier.minRecent || flow.ratio < tier.flowRatio) return false;
  return true;
}

// Which evidence tier applies right now: strict while entries are on pace for the
// 20-coin bar inside six hours, looser (and smaller) only when falling behind.
function currentTier(state: BotState): Tier {
  const elapsedHours = startSec > 0 ? Math.max(0, (nowSec - startSec) / 3600) : 0;
  const desired = Math.min(PACE_TARGET, 5 * elapsedHours);
  let entries = bought.size;
  for (const p of state.pending.values()) if (p.order.side === 'buy') entries += 1;
  if (elapsedHours > 4.5 && roundTripped.size + state.positions.size < BAR_COINS) return TIERS[3];
  if (entries < desired - 5 || (elapsedHours > 3 && entries < 15)) return TIERS[2];
  if (entries < desired - 2) return TIERS[1];
  return TIERS[0];
}

function stakeSol(state: BotState, mint: string, equity: number, tier: Tier): number {
  // Scale down as the bank bleeds: full size while healthy, half after -5%, quarter after -10%.
  const dd = peakEquitySol > 0 ? 1 - equity / peakEquitySol : 0;
  const scale = dd >= 0.1 ? 0.25 : dd >= 0.05 ? 0.5 : 1;
  const capSol = Number(state.maxBuyLamports(mint)) / SOL;
  return Math.min(tier.stake * scale, capSol * 0.95);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    const orders: OrderInput[] = [];
    const equity = equitySol(state);
    if (equity > peakEquitySol) peakEquitySol = equity;
    const drawdown = peakEquitySol > 0 ? 1 - equity / peakEquitySol : 0;

    // ---- exits first: protecting capital outranks finding the next coin ----
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      let h = held.get(mint);
      if (!h) {
        h = { entryAt: nowSec, peakValueSol: 0, selling: false };
        held.set(mint, h);
      }
      if (h.selling || (c && c.pendingSince !== null)) continue;
      const value = sellValueSol(state, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / SOL;
      if (value > h.peakValueSol) h.peakValueSol = value;
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const heldSec = nowSec - h.entryAt;
      const stale = c ? nowSec - c.lastTradeAt > STALE_SEC : false;
      const trailHit =
        h.peakValueSol > cost * (1 + TRAIL_ARM) && value < h.peakValueSol * (1 - TRAIL_GIVEBACK);
      const exit =
        pnl <= HARD_STOP ||
        pnl >= TAKE_PROFIT ||
        trailHit ||
        stale ||
        heldSec > MAX_HOLD_SEC ||
        (heldSec > TIME_STOP_SEC && pnl < -0.05) ||
        (c !== undefined && c.creatorSold);
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 3000, // exiting a dying coin: accept the move, do not get stuck
        });
        h.selling = true;
        if (c) c.pendingSince = batch.slot;
      }
    }

    // ---- entries ----
    const barMet = roundTripped.size >= BAR_COINS;
    const killed = drawdown >= KILL_DRAWDOWN && barMet;
    if (!killed) {
      const tier = currentTier(state);
      let slots = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) -
        state.committedPositionCount();
      // Candidate coins touched by this batch, best momentum first (deterministic tie-break).
      const seen = new Set<string>();
      const candidates: { c: Coin; mom: number }[] = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const c = coins.get(e.mint);
        if (!c || state.positions.has(e.mint)) continue;
        if (entrySignal(c, tier)) candidates.push({ c, mom: momentum(c) ?? 0 });
      }
      candidates.sort((a, b) => b.mom - a.mom || (a.c.mint < b.c.mint ? -1 : 1));
      for (const { c } of candidates) {
        if (slots <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const stake = stakeSol(state, c.mint, equity, tier);
        // Until the 20-coin bar is met, even a minimum-size round trip counts; after that,
        // only stakes that can actually move the bank.
        const minStake = barMet ? MIN_STAKE_SOL : 0.015;
        if (stake < minStake) continue;
        const lamports = BigInt(Math.floor(stake * SOL));
        if (lamports + state.txFeeLamports() > state.freeCashLamports()) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: lamports,
          max_slippage_bps: 800,
        });
        c.entered = true;
        c.pendingSince = batch.slot;
        slots -= 1;
      }
    }
    return orders;
  },
});
