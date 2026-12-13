// Dip-rebound bot for the pumpfun-replay harness (agent-fun/replay/v2).
// Protocol recap: the harness sends hello, then one batch per slot with events,
// marks, fills and the account; we answer each batch with orders for that slot.
// Orders decided on slot s fill at slot s + latency_slots, so every exit rule
// here is checked on each batch and sized to survive a 2-slot delay.
import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry filter: a coin that already proved demand, retraced hard from its
// peak, and is rebounding off the recent low with buy flow still dominant.
const LOOKBACK_SLOTS = 400;
const MIN_REAL_SOL = 1;
const MAX_REAL_SOL = 65;
const MIN_BUYERS = 30;
const MIN_TRADES = 35;
const MAX_AGE_SLOTS = 6_000;
const DIP_MAX_OF_PEAK = 0.8;
const DIP_MIN_OF_PEAK = 0.2;
const MIN_REBOUND = 1.35;
const MIN_BUY_FLOW = 0.3;
const MIN_WINDOW_FLOW = 0.55;
const MIN_WINDOW_BUYERS = 6;
const MIN_WINDOW_VOL_SOL = 1;
const SIZE_SOL = 0.6;
const MIN_SIZE_SOL = 0.01;
const MAX_ENTRIES_PER_MINT = 3;
const COOLDOWN_SLOTS = 300;

// Exit rules: cut losers fast, but let proven winners run. A position that
// has peaked at RUNNER_MULT or better switches to runner mode: no take
// profit, a wide trailing stop, and a long max hold, so a coin that keeps
// graduating is held instead of sold into its first spike.
const STOP_LOSS = 0.92;
const MAX_HOLD_SLOTS = 90;
const RUNNER_MULT = 1.4;
const RUNNER_MAX_HOLD_SLOTS = 3_000;
const TRAIL_DROP = 0.35;
const INACTIVE_SLOTS = 250;
const SLIPPAGE_BPS = 3000;

interface MintTrack {
  createdSlot: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  lastTradeSlot: number;
  peakPrice: number;
  hist: { slot: number; price: number }[];
  entries: number;
  cooldownUntil: number;
  creator: string;
  creatorSold: boolean;
  recent: { slot: number; isBuy: boolean; sol: number; user: string }[];
}

interface HeldTrack {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  guardrail: boolean;
}

// Guardrail pacing: the final window is 6 hours (~52k slots) and needs a
// round trip of at least 0.01 SOL on at least 20 coins. The alpha filter
// alone may not trade that often in 6 hours, so when the qualifying-coin
// pace falls behind, small liquid dip entries top the count up.
const GUARDRAIL_TARGET_COINS = 28;
const GUARDRAIL_WINDOW_SLOTS = 52_000;
const GUARDRAIL_SIZE_SOL = 0.02;
const GUARDRAIL_MAX_OPEN = 2;
let firstSlot = -1;
const qualifyingCoins = new Set<string>();
const guardrailPending = new Set<string>();

const tracks = new Map<string, MintTrack>();
const held = new Map<string, HeldTrack>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function trackFor(mint: string, slot: number): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      createdSlot: slot,
      trades: 0,
      buyers: new Set(),
      buyVol: 0,
      sellVol: 0,
      lastTradeSlot: slot,
      peakPrice: 0,
      hist: [],
      entries: 0,
      cooldownUntil: 0,
      creator: '',
      creatorSold: false,
      recent: [],
    };
    tracks.set(mint, t);
  }
  return t;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const touched = new Set<string>();

  for (const e of batch.events) {
    touched.add(e.mint);
    const t = trackFor(e.mint, slot);
    if (e.event === 'CreateEvent') {
      t.createdSlot = slot;
      t.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      t.trades += 1;
      t.lastTradeSlot = slot;
      const sol = Number(e.sol_amount) / LAMPORTS;
      if (e.is_buy) {
        t.buyers.add(e.user);
        t.buyVol += sol;
      } else {
        t.sellVol += sol;
        if (e.user === t.creator) t.creatorSold = true;
      }
      t.recent.push({ slot, isBuy: e.is_buy, sol, user: e.user });
      while (t.recent.length > 0 && t.recent[0].slot < slot - LOOKBACK_SLOTS) t.recent.shift();
      const pr = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (pr > t.peakPrice) t.peakPrice = pr;
      t.hist.push({ slot, price: pr });
      while (t.hist.length > 0 && t.hist[0].slot < slot - LOOKBACK_SLOTS) t.hist.shift();
    }
  }

  // Learn entry prices from our own fills.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const curve = state.curves.get(f.mint);
    if (f.side === 'buy' && curve) {
      const pr = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (BigInt(f.quote_lamports) >= BigInt(Math.floor(MIN_SIZE_SOL * LAMPORTS))) {
        qualifyingCoins.add(f.mint);
      }
      if (!held.has(f.mint)) {
        held.set(f.mint, {
          entrySlot: slot,
          entryPrice: pr,
          peakPrice: pr,
          guardrail: guardrailPending.has(f.mint),
        });
      }
      guardrailPending.delete(f.mint);
    } else if (f.side === 'sell') {
      if (!state.positions.has(f.mint)) {
        held.delete(f.mint);
        const t = tracks.get(f.mint);
        if (t) t.cooldownUntil = slot + COOLDOWN_SLOTS;
      }
    }
  }

  const orders: OrderInput[] = [];
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // Exits first: free the position slots before looking for entries.
  for (const [mint, pos] of state.positions) {
    if (pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const pr = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: slot, entryPrice: pr, peakPrice: pr, guardrail: false };
      held.set(mint, h);
    }
    if (pr > h.peakPrice) h.peakPrice = pr;
    const mult = h.entryPrice > 0 ? pr / h.entryPrice : 1;
    const heldSlots = slot - h.entrySlot;
    const t = tracks.get(mint);
    const inactive = t ? slot - t.lastTradeSlot : 0;
    const runner = !h.guardrail && h.peakPrice / h.entryPrice >= RUNNER_MULT;
    const tp = h.guardrail ? 1.12 : runner ? Infinity : 1.5;
    const sl = h.guardrail ? 0.92 : runner ? 1.0 : STOP_LOSS;
    const maxHold = h.guardrail ? 150 : runner ? RUNNER_MAX_HOLD_SLOTS : MAX_HOLD_SLOTS;
    const shouldExit =
      mult >= tp ||
      mult <= sl ||
      heldSlots >= maxHold ||
      (runner && pr <= h.peakPrice * (1 - TRAIL_DROP)) ||
      (!runner && inactive >= INACTIVE_SLOTS && heldSlots > 30);
    if (shouldExit && pos.token_amount > 0n) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingMints.add(mint);
    }
  }

  // Entries: rank candidates, fill free position slots only.
  const pendingBuys = [...state.pending.values()].filter((p) => p.order.side === 'buy').length;
  const maxOpen = state.hello.caps.max_open_positions;
  let free = maxOpen - state.positions.size - pendingBuys;
  const cashSol = Number(state.freeCashLamports()) / LAMPORTS;
  if (free > 0 && cashSol > 0.05 && orders.length < state.hello.caps.max_orders_per_batch) {
    const cands: { score: number; mint: string; sizeSol: number }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (!curve || !t || curve.complete) continue;
      if (t.entries >= MAX_ENTRIES_PER_MINT || t.cooldownUntil > slot) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (t.buyers.size < MIN_BUYERS || t.trades < MIN_TRADES) continue;
      const age = slot - t.createdSlot;
      if (age > MAX_AGE_SLOTS) continue;
      const pr = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (pr <= 0 || t.peakPrice <= 0 || t.hist.length === 0) continue;
      if (pr > t.peakPrice * DIP_MAX_OF_PEAK || pr < t.peakPrice * DIP_MIN_OF_PEAK) continue;
      let lo = Infinity;
      for (const h of t.hist) if (h.price < lo) lo = h.price;
      const rebound = lo > 0 && lo < Infinity ? pr / lo : 1;
      if (rebound < MIN_REBOUND) continue;
      const flow = t.buyVol / (t.buyVol + t.sellVol + 1e-9);
      if (flow < MIN_BUY_FLOW) continue;
      if (t.creatorSold) continue;
      let wBuy = 0;
      let wSell = 0;
      const wUsers = new Set<string>();
      for (const r of t.recent) {
        if (r.isBuy) { wBuy += r.sol; wUsers.add(r.user); } else { wSell += r.sol; }
      }
      if (wBuy / (wBuy + wSell + 1e-9) < MIN_WINDOW_FLOW) continue;
      if (wUsers.size < MIN_WINDOW_BUYERS) continue;
      if (wBuy + wSell < MIN_WINDOW_VOL_SOL) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const sizeSol = Math.min(SIZE_SOL, capSol, cashSol * 0.25);
      if (sizeSol < MIN_SIZE_SOL) continue;
      const score = (rebound * Math.min(t.buyers.size, 80)) / (1 + age / 2000);
      cands.push({ score, mint, sizeSol });
    }
    cands.sort((a, b) => b.score - a.score);
    for (const c of cands) {
      if (free <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      const t = tracks.get(c.mint);
      if (t) t.entries += 1;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(c.sizeSol * LAMPORTS)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      free -= 1;
    }
  }

  // Guardrail sleeve: only when the qualifying pace is behind schedule.
  const elapsed = slot - firstSlot;
  const paceNeeded = (GUARDRAIL_TARGET_COINS * Math.min(elapsed, GUARDRAIL_WINDOW_SLOTS)) / GUARDRAIL_WINDOW_SLOTS;
  const guardrailOpen = [...held.values()].filter((h) => h.guardrail).length + guardrailPending.size;
  if (
    elapsed > 6_000 &&
    qualifyingCoins.size + state.positions.size < paceNeeded &&
    guardrailOpen < GUARDRAIL_MAX_OPEN &&
    state.positions.size + pendingBuys < maxOpen &&
    orders.length < state.hello.caps.max_orders_per_batch &&
    cashSol > 0.05
  ) {
    const cands: { score: number; mint: string }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint) || qualifyingCoins.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (!curve || !t || curve.complete || t.creatorSold) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < 5 || realSol > 60) continue;
      if (t.buyers.size < 20 || t.trades < 40) continue;
      const pr = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (pr <= 0 || t.peakPrice <= 0 || t.hist.length === 0) continue;
      if (pr > t.peakPrice * 0.9) continue;
      let lo = Infinity;
      let wBuy = 0;
      let wSell = 0;
      for (const h of t.hist) if (h.price < lo) lo = h.price;
      for (const r of t.recent) {
        if (r.isBuy) wBuy += r.sol;
        else wSell += r.sol;
      }
      if (lo === Infinity || pr / lo < 1.05) continue;
      if (wBuy / (wBuy + wSell + 1e-9) < 0.6) continue;
      cands.push({ score: wBuy, mint });
    }
    cands.sort((a, b) => b.score - a.score);
    if (cands.length > 0) {
      const mint = cands[0].mint;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const sizeSol = Math.min(GUARDRAIL_SIZE_SOL, capSol);
      if (sizeSol >= MIN_SIZE_SOL) {
        guardrailPending.add(mint);
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
