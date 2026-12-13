// Sharpest 6h — an early-entry, accumulate-without-chasing pump.fun paper trader.
//
// Idea, in one paragraph: on a fresh bonding curve the downside is mechanically
// bounded. The virtual SOL reserve starts near 30 SOL, so a coin bought while its
// real reserve is only 1–6 SOL can fall at most to roughly the launch price
// (a ~7–30% loss) even if every other holder exits, while the upside if the coin
// keeps attracting buyers is a multiple. The expensive mistake is chasing: buying
// after the reserve has already run to 15+ SOL, or averaging up into a vertical
// move, turns that asymmetry around (the floor is then 50%+ below entry and the
// 2-slot fill latency means exits gap through any stop). So this bot only enters
// young coins with broad, buy-dominated flow and no creator selling, builds the
// position in small slices only while the price is still near the first fill,
// and then lets winners run behind a wide trailing exit instead of scalping them.
//
// Parameters were sanity-checked against the kit's published dev window split
// into four 6-hour quarters (own simulator, 2-slot latency, 125 bps curve fees,
// 2% failed transactions, per-reply size cap). That is a tuning check on one
// historical window, not a forecast: most individual trades lose a bounded
// amount and the result depends on a minority of coins running.
//
// Determinism: no clock, no environment, no Math.random. Elapsed time is read
// from event timestamps/slots in the replay itself.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry (main sleeve) -------------------------------------------------
const ENTRY_AGE_MAX_SLOTS = 400; // ~2–3 minutes after creation
const ENTRY_RESERVE_MIN_SOL = 1.0; // below this the size cap is dust
const ENTRY_RESERVE_MAX_SOL = 6.0; // above this the floor is too far below
const ENTRY_MIN_BUYERS = 6; // distinct buyers seen so far
const ENTRY_MIN_BUY_SHARE = 0.7; // buy share of volume, last 300 slots
const FIRST_BUY_MAX_SOL = 0.06;
const MIN_BUY_SOL = 0.012; // keeps every round trip above the 0.01 SOL guardrail

// ---- accumulation ---------------------------------------------------------
// The per-reply cap (1% of real reserve) makes a single early buy small, so the
// position is built in slices — but only while price has not run away from the
// first fill. Averaging up into a spike was the single biggest loss source in
// simulation, hence the hard price ceiling relative to entry.
const TARGET_STAKE_SOL = 0.2;
const MAX_BUYS_PER_MINT = 6;
const ADD_GAP_SLOTS = 4;
const ADD_RESERVE_MAX_SOL = 8.0;
const ADD_MIN_BUY_SHARE = 0.55;
const ADD_PRICE_CEILING = 1.1; // × first-fill price
const ADD_AGE_MAX_SLOTS = 600;

// ---- exit -----------------------------------------------------------------
const STOP_MULT = 0.7; // hard stop at −30% of cost (near the curve floor)
const TRAIL_ARM_MULT = 1.5; // trailing exit arms once up +50%
const TRAIL_KEEP = 0.7; // …and exits on a 30% give-back from the peak
const TIME_EXIT_SLOTS = 750; // ~5 min: recycle slots out of coins that stall
const TIME_EXIT_GAIN = 1.25; // …unless already up at least +25%
const MAX_HOLD_SLOTS = 9_000;
const INACTIVE_SLOTS = 1_500; // no trades at all: dead coin, free the slot

// ---- window / risk management ---------------------------------------------
const ENTRY_UNTIL_HOURS = 5.55; // 6h window: no fresh risk in the last stretch
const FLATTEN_AT_HOURS = 5.85; // sell everything ourselves before the flatten
const DRAWDOWN_STOP = 0.1; // stop entering if equity is 10% under starting capital
const DRAWDOWN_SCALE = 0.05; // halve-ish stakes (×0.6) once 5% under

// ---- guardrail pacing -------------------------------------------------------
// The competition requires a ≥0.01 SOL round trip on at least 20 coins. The main
// sleeve normally clears that on its own; only if the pace is genuinely behind
// after 2.5h are the entry filters loosened a notch, and only after 4h with the
// quota still unmet does a small-stake, fast-exit quota sleeve switch on.
const ROUND_TRIP_TARGET = 20;
const LOOSEN_AFTER_HOURS = 2.5;
const QUOTA_AFTER_HOURS = 4.0;
const QUOTA_STAKE_SOL = 0.03;
const QUOTA_HOLD_SLOTS = 300;

const BUY_SLIPPAGE_BPS = 800; // refuse to chase a spike during the 2-slot latency
const SELL_SLIPPAGE_BPS = 10_000; // an exit that gets rejected is worse than any price
const RETRY_COOLDOWN_SLOTS = 25;
const MAX_ATTEMPTS_PER_MINT = 3;

interface MintStats {
  createdSlot: number;
  creator: string | null;
  creatorSold: boolean;
  buyers: Set<string>;
  recent: { slot: number; isBuy: boolean; sol: number }[];
  lastTradeSlot: number;
}

interface PositionMeta {
  sleeve: 'main' | 'quota';
  entrySlot: number;
  peakMult: number;
  buys: number;
  lastBuySlot: number;
  entryPrice: number; // lamports per token at first fill
  targetSol: number;
  lastCostLamports: bigint;
}

export function createStrategy(): Bot {
  const stats = new Map<string, MintStats>();
  const meta = new Map<string, PositionMeta>();
  const traded = new Set<string>(); // mints with a filled buy: never re-enter
  const roundTripped = new Set<string>();
  const attempts = new Map<string, { count: number; lastSlot: number }>();
  let firstSlot: number | null = null;
  let firstTimestamp: number | null = null;
  let lastTimestamp: number | null = null;

  function statsFor(mint: string, slot: number): MintStats {
    let s = stats.get(mint);
    if (s === undefined) {
      s = {
        createdSlot: slot,
        creator: null,
        creatorSold: false,
        buyers: new Set(),
        recent: [],
        lastTradeSlot: slot,
      };
      stats.set(mint, s);
    }
    return s;
  }

  function buyShare(s: MintStats, slot: number): number {
    let buy = 0;
    let sell = 0;
    for (const t of s.recent) {
      if (t.slot < slot - 300) continue;
      if (t.isBuy) buy += t.sol;
      else sell += t.sol;
    }
    return buy + sell > 0 ? buy / (buy + sell) : 0;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const feeRate =
        (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) / 10_000;
      const capitalSol = Number(state.hello.capital.lamports) / LAMPORTS;

      // ---- fold fills into position metadata ------------------------------
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          traded.add(f.mint);
          const tokens = Number(f.token_amount);
          const existing = meta.get(f.mint);
          if (existing === undefined) {
            meta.set(f.mint, {
              sleeve: 'main',
              entrySlot: f.slot,
              peakMult: 1,
              buys: 1,
              lastBuySlot: f.slot,
              entryPrice: tokens > 0 ? Number(f.quote_lamports) / tokens : 0,
              targetSol: TARGET_STAKE_SOL,
              lastCostLamports: BigInt(f.quote_lamports),
            });
          } else {
            existing.buys += 1;
            existing.lastBuySlot = f.slot;
            if (existing.entryPrice === 0 && tokens > 0) {
              existing.entryPrice = Number(f.quote_lamports) / tokens;
              existing.entrySlot = f.slot;
            }
          }
        } else {
          const m = meta.get(f.mint);
          if (m !== undefined && m.lastCostLamports >= BigInt(Math.floor(0.01 * LAMPORTS))) {
            roundTripped.add(f.mint);
          }
          if (!state.positions.has(f.mint)) meta.delete(f.mint);
        }
      }

      // ---- fold events into per-mint stats --------------------------------
      const touched = new Set<string>();
      for (const e of batch.events) {
        const ts = e.block_time ?? (e.timestamp !== undefined ? Number(e.timestamp) : null);
        if (ts !== null && Number.isFinite(ts) && ts > 0) {
          if (firstTimestamp === null) firstTimestamp = ts;
          if (lastTimestamp === null || ts > lastTimestamp) lastTimestamp = ts;
        }
        if (e.event === 'CreateEvent') {
          const s = statsFor(e.mint, e.slot);
          s.createdSlot = e.slot;
          s.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const s = statsFor(e.mint, e.slot);
          if (s.creator === null) s.creator = e.creator;
          if (!e.is_buy && e.user === s.creator) s.creatorSold = true;
          if (e.is_buy && s.buyers.size < 200) s.buyers.add(e.user);
          s.recent.push({ slot: e.slot, isBuy: e.is_buy, sol: Number(e.quote_amount) / LAMPORTS });
          while (s.recent.length > 0 && s.recent[0].slot < slot - 300) s.recent.shift();
          s.lastTradeSlot = e.slot;
          touched.add(e.mint);
        }
      }
      // Bound memory on long replays: forget long-dead mints we do not hold.
      if (stats.size > 4_000) {
        for (const [mint, s] of stats) {
          if (stats.size <= 3_000) break;
          if (!state.positions.has(mint) && slot - s.lastTradeSlot > 9_000) stats.delete(mint);
        }
      }

      const elapsedHours =
        firstTimestamp !== null && lastTimestamp !== null && lastTimestamp > firstTimestamp
          ? (lastTimestamp - firstTimestamp) / 3_600
          : (slot - (firstSlot ?? slot)) / 9_000;

      const priceOf = (mint: string): number => {
        const c = state.curves.get(mint);
        if (c === undefined || c.virtual_token_reserves === 0n) return 0;
        return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
      };
      const reserveSol = (mint: string): number => {
        const c = state.curves.get(mint);
        return c === undefined ? 0 : Number(c.real_quote_reserves) / LAMPORTS;
      };

      // ---- equity / drawdown ----------------------------------------------
      let equitySol = Number(state.cash) / LAMPORTS;
      for (const [mint, holding] of state.positions) {
        equitySol += (Number(holding.token_amount) * priceOf(mint) * (1 - feeRate)) / LAMPORTS;
      }
      const stakeScale = equitySol < capitalSol * (1 - DRAWDOWN_SCALE) ? 0.6 : 1;
      const entriesAllowed =
        elapsedHours < ENTRY_UNTIL_HOURS && equitySol > capitalSol * (1 - DRAWDOWN_STOP);

      const orders: OrderInput[] = [];
      const pendingMints = new Set<string>();
      const pendingSells = new Set<string>();
      for (const p of state.pending.values()) {
        pendingMints.add(p.order.mint);
        if (p.order.side === 'sell') pendingSells.add(p.order.mint);
      }
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // ---- exits first ------------------------------------------------------
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrders) break;
        // A pending accumulation buy must not delay an exit decision.
        if (pendingSells.has(mint)) continue;
        const m = meta.get(mint);
        const cost = Number(holding.cost_lamports);
        if (m !== undefined) m.lastCostLamports = holding.cost_lamports;
        const value = Number(holding.token_amount) * priceOf(mint) * (1 - feeRate);
        const mult = cost > 0 ? value / cost : 1;
        const heldSlots = m === undefined ? 0 : slot - m.entrySlot;
        if (m !== undefined && mult > m.peakMult) m.peakMult = mult;
        const s = stats.get(mint);
        let sell = false;
        if (elapsedHours >= FLATTEN_AT_HOURS) sell = true;
        else if (m?.sleeve === 'quota') {
          sell = heldSlots >= QUOTA_HOLD_SLOTS || mult >= 1.15 || mult <= 0.88;
        } else if (mult <= STOP_MULT) sell = true;
        else if (m !== undefined && m.peakMult >= TRAIL_ARM_MULT && mult <= m.peakMult * TRAIL_KEEP)
          sell = true;
        else if (heldSlots >= MAX_HOLD_SLOTS) sell = true;
        else if (heldSlots >= TIME_EXIT_SLOTS && mult < TIME_EXIT_GAIN) sell = true;
        else if (
          s !== undefined &&
          heldSlots > 200 &&
          slot - s.lastTradeSlot >= INACTIVE_SLOTS &&
          mult < 1.1
        )
          sell = true;
        if (sell) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
        }
      }

      if (!entriesAllowed) return orders;

      // ---- entries and accumulation -----------------------------------------
      const projectedRoundTrips = roundTripped.size + state.positions.size;
      const behindPace =
        elapsedHours > LOOSEN_AFTER_HOURS &&
        projectedRoundTrips < (ROUND_TRIP_TARGET * elapsedHours) / 5.5 + 1;
      const quotaMode =
        elapsedHours > QUOTA_AFTER_HOURS &&
        elapsedHours < 5.4 &&
        projectedRoundTrips < ROUND_TRIP_TARGET;

      let committed = state.committedPositionCount();
      const maxPositions = state.hello.caps.max_open_positions;
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      const cashFloor = BigInt(Math.floor(0.5 * LAMPORTS)); // never spend the last 0.5 SOL

      interface Candidate {
        mint: string;
        score: number;
        kind: 'add' | 'main' | 'quota';
        amountSol: number;
      }
      const candidates: Candidate[] = [];

      for (const mint of touched) {
        if (pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        const s = stats.get(mint);
        if (curve === undefined || curve.complete || s === undefined) continue;
        const reserve = reserveSol(mint);
        const share = buyShare(s, slot);
        const age = slot - s.createdSlot;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (capSol < MIN_BUY_SOL) continue;

        const holding = state.positions.get(mint);
        if (holding !== undefined) {
          // Accumulate only near the first-fill price, never into a spike.
          const m = meta.get(mint);
          if (m === undefined || m.sleeve !== 'main') continue;
          const costSol = Number(holding.cost_lamports) / LAMPORTS;
          if (m.buys >= MAX_BUYS_PER_MINT || costSol >= m.targetSol) continue;
          if (slot - m.lastBuySlot < ADD_GAP_SLOTS) continue;
          if (reserve > ADD_RESERVE_MAX_SOL || share < ADD_MIN_BUY_SHARE) continue;
          if (age > ADD_AGE_MAX_SLOTS || s.creatorSold) continue;
          if (m.entryPrice > 0 && priceOf(mint) > m.entryPrice * ADD_PRICE_CEILING) continue;
          const amountSol = Math.min(capSol * 0.98, m.targetSol - costSol);
          if (amountSol >= MIN_BUY_SOL) {
            candidates.push({ mint, score: 10 + share, kind: 'add', amountSol });
          }
          continue;
        }

        if (traded.has(mint) || s.creatorSold) continue;
        const attempt = attempts.get(mint);
        if (attempt !== undefined) {
          if (attempt.count >= MAX_ATTEMPTS_PER_MINT) continue;
          if (slot - attempt.lastSlot < RETRY_COOLDOWN_SLOTS) continue;
        }

        const ageMax = behindPace ? 900 : ENTRY_AGE_MAX_SLOTS;
        const reserveMax = behindPace ? 8 : ENTRY_RESERVE_MAX_SOL;
        const minBuyers = behindPace ? 5 : ENTRY_MIN_BUYERS;
        const minShare = behindPace ? 0.65 : ENTRY_MIN_BUY_SHARE;
        if (
          age <= ageMax &&
          reserve >= ENTRY_RESERVE_MIN_SOL &&
          reserve <= reserveMax &&
          s.buyers.size >= minBuyers &&
          share >= minShare
        ) {
          candidates.push({
            mint,
            score: share + Math.min(s.buyers.size, 20) / 50,
            kind: 'main',
            amountSol: Math.min(capSol * 0.98, FIRST_BUY_MAX_SOL) * stakeScale,
          });
        } else if (
          quotaMode &&
          reserve >= 4 &&
          reserve <= 30 &&
          s.buyers.size >= 8 &&
          share >= 0.55 &&
          age <= 3_600
        ) {
          candidates.push({
            mint,
            score: share,
            kind: 'quota',
            amountSol: Math.min(capSol * 0.98, QUOTA_STAKE_SOL),
          });
        }
      }

      // Adds first (finish building what we already chose), then best-scored
      // fresh entries; mint string breaks ties so the order is deterministic.
      candidates.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
      );
      for (const c of candidates) {
        if (orders.length >= maxOrders) break;
        if (c.kind !== 'add' && committed >= maxPositions) continue;
        if (c.amountSol < MIN_BUY_SOL) continue;
        const amount = BigInt(Math.floor(c.amountSol * LAMPORTS));
        if (freeCash - amount - txFee < cashFloor) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= amount + txFee;
        if (c.kind !== 'add') {
          committed += 1;
          const attempt = attempts.get(c.mint) ?? { count: 0, lastSlot: slot };
          attempt.count += 1;
          attempt.lastSlot = slot;
          attempts.set(c.mint, attempt);
          // Pre-create metadata so sleeve/target survive the fill; the fill
          // handler fills in entry price and slot. Removed implicitly if the
          // buy never fills and a later position in this mint is impossible
          // (attempts are capped and traded mints are never re-entered).
          if (!meta.has(c.mint)) {
            meta.set(c.mint, {
              sleeve: c.kind === 'quota' ? 'quota' : 'main',
              entrySlot: slot,
              peakMult: 1,
              buys: 0,
              lastBuySlot: slot,
              entryPrice: 0,
              targetSol: TARGET_STAKE_SOL * stakeScale,
              lastCostLamports: 0n,
            });
          }
        }
      }

      return orders;
    },
  };
}
