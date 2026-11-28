// Steady Dip — mean-reversion dip-buy paper bot for pump.fun replays.
//
// How the moving parts fit together (agent-fun/replay/v2):
// - Hello handshake: the first stdin line is `hello` (protocol agent-fun/replay/v2,
//   seed, capital 10 SOL, caps, latency_slots, fees). runBot builds BotState from
//   it and calls onHello once, before the first batch. onHello here is a no-op:
//   every decision is driven by the batch stream alone, so the two graded
//   executions agree byte for byte.
// - Batch loop: for each batch the shim folds fills, then the account, then marks,
//   then events into state — in that order — and only then calls onBatch. I return
//   an array of orders; the shim validates them (at most hello.caps
//   .max_orders_per_batch = 16, well-formed, client_id rules) and writes exactly
//   one reply line echoing the batch seq.
// - Orders and slot timing: an order decided on slot s fills at s + latency_slots
//   (s + 2). Entry signals therefore read reserves as of the decision slot and the
//   fill lands two slots later under 1500 bps buy slippage; sells go out at
//   10000 bps so slippage never refuses them. All slot arithmetic (maturity 4000,
//   signal window 40, exit cooldown 150) uses batch.slot and the event slots
//   from the stream — never a clock.
//
// Strategy: buy the pullback, not the breakout. Per mint we keep a rolling tape
// of trades; when a mature curve (2000+ slots old — v8 uses 4000) ran up >= 12%
// over a 40-slot window, pulled back >= 3% from the window high but is still
// >= 4% above the window start, has bounced >= 2% off the window low, and
// buyers are still present (net buy SOL >= 1.0, >= 5 distinct buyers, no single
// buyer over 60%), we buy a fixed 0.04 SOL stake — one buy only, never pyramid.
// Exits are take-profit 50%, stop-loss 15%, a trailing stop armed at +10% that
// fires 15% below the peak, any single sell >= 5 SOL on the mint, and no time
// limit (the harness flattens at the end; the timeout used to sell positions
// near flat minus fees). Tiny 0.01 SOL probe round trips keep the
// 20-distinct-mint guardrail pace when strategy fills lag it (coin pace 25 over
// 6h, fill pace 40 over 6h, both saturating once 6h have passed).
//
// Fully deterministic: no Date, no Math.random, no process.env, no network, no
// dynamic import, no eval. Money is bigint lamports throughout; price ratios are
// compared by cross-multiplication so no float ever decides an order. Iteration
// is over insertion-ordered Maps fed by the batch stream, in batch event order.
// Evaluation order inside a batch: exits first, then probe sells, then entries
// and probe buys. At most 16 orders per batch.

import type { Batch, Bot, BotState, Mark, OrderInput } from './vendor/makefun-bot.ts';

export interface StrategyParams {
  /** Fixed stake per strategy position, lamports. */
  stakeLamports: bigint;
  /** Probe buy size, lamports (== the round-trip minimum). */
  probeLamports: bigint;
  /** Curve must be at least this many slots old to enter. */
  maturitySlots: number;
  /** Real SOL reserve window for entries, lamports. */
  minRealSolLamports: bigint;
  maxRealSolLamports: bigint;
  /** Signal lookback window, slots. */
  windowSlots: number;
  /** Run-up: window high >= start * (1 + runupBps/10000). */
  runupBps: number;
  /** Pullback: current price <= high * (1 - pullbackBps/10000). */
  pullbackBps: number;
  /** Trend alive: current price >= start * (1 + aboveStartBps/10000). */
  aboveStartBps: number;
  /** Net buy SOL over the window, lamports. */
  minNetBuyLamports: bigint;
  /** Distinct buying wallets over the window. */
  minBuyers: number;
  /** Largest single buyer <= this share (bps) of window buy SOL. */
  maxLargestBuyerBps: number;
  /** Take-profit: close value >= cost * takeProfitBps/10000. */
  takeProfitBps: number;
  /** Stop-loss: close value <= cost * stopLossBps/10000. */
  stopLossBps: number;
  /** Trailing stop arms once close value >= cost * trailArmBps/10000. */
  trailArmBps: number;
  /** Trailing stop fires when value <= peak * (1 - trailDropBps/10000). */
  trailDropBps: number;
  /** Any single sell >= this many lamports on the mint exits the position. */
  bigSellLamports: bigint;
  /** Time-limit exit after this many slots held. */
  maxHoldSlots: number;
  /** Time limit waived while up >= holdKeepUpBps/10000. */
  holdKeepUpBps: number;
  /** Cooldown after an exit on the same mint, slots. */
  cooldownSlots: number;
  /** Max open strategy positions. */
  maxOpenPositions: number;
  /** Max total cost across open strategy positions, lamports. */
  maxTotalCostLamports: bigint;
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Probe target needs real SOL >= this (1% cap must admit a probe buy). */
  probeMinRealSolLamports: bigint;
  /** Guardrail pace targets over the 6h window. */
  targetCoins: number;
  targetFills: number;
  windowSeconds: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  stakeLamports: 40_000_000n, // 0.04 SOL
  probeLamports: 10_000_000n, // 0.01 SOL
  maturitySlots: 4000, // (reverted from 6000: win rate fell 25.8% -> 21%)
  minRealSolLamports: 5_000_000_000n, // 5 SOL (was 1: only curves with real traction)
  maxRealSolLamports: 80_000_000_000n, // 80 SOL
  windowSlots: 40,
  runupBps: 1200, // +12% (v5: the strictest v6 filters selected blow-off tops, win rate fell to 11%)
  pullbackBps: 300, // -3% from high
  aboveStartBps: 400, // +4% above window start
  minNetBuyLamports: 1_000_000_000n, // 1.0 SOL
  minBuyers: 5,
  maxLargestBuyerBps: 6000, // 60%
  takeProfitBps: 15000, // +50% (was +20%: top-3 coins made 68% of gains — fat tails pay; let runners run, trailing stop does the exiting)
  stopLossBps: 8500, // -15% (reverted from -20%: win rate flat, losses bigger)
  trailArmBps: 11000, // +10% (v8 test)
  trailDropBps: 1500, // -15% from peak (v8 test)
  bigSellLamports: 5_000_000_000n, // 5 SOL
  maxHoldSlots: 1000000000, // (v7: effectively no time limit — the harness flattens at the end. v5's 6000-slot timeout sold positions near flat minus fees; the trailing stop and stop-loss do the exiting now)
  holdKeepUpBps: 10800, // +8%
  cooldownSlots: 150, // (reverted from 400: no gain, win rate fell 20% -> 17.6%)
  maxOpenPositions: 5,
  maxTotalCostLamports: 250_000_000n, // 0.25 SOL
  buySlippageBps: 1500,
  sellSlippageBps: 10000,
  probeMinRealSolLamports: 1_200_000_000n, // 1.2 SOL
  targetCoins: 25,
  targetFills: 40, // (was 100: the guardrail needs 20 coins, not fills — min_fills is 0. Probes are pure fee drag, so pace fills lightly and let the coin target do the guardrail work)
  windowSeconds: 21600, // 6h
};

/** A price as an exact rational: virtual_quote_reserves / virtual_token_reserves. */
interface Price {
  n: bigint;
  d: bigint;
}

/** p >= q * num/den, exact integer cross-multiplication. */
function priceGteScaled(p: Price, q: Price, num: bigint, den: bigint): boolean {
  return p.n * q.d * den >= q.n * p.d * num;
}

/** p <= q * num/den, exact integer cross-multiplication. */
function priceLteScaled(p: Price, q: Price, num: bigint, den: bigint): boolean {
  return p.n * q.d * den <= q.n * p.d * num;
}

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
  price: Price;
}

interface CurveTape {
  created: number | null;
  trades: TapeTrade[];
  complete: boolean;
}

interface TrackedPosition {
  entrySlot: number;
  peakValue: bigint;
  armed: boolean;
}

type ProbeState = 'idle' | 'buyPending' | 'bought' | 'sellPending';

const FEE_NUM = 9875n; // curve fee is 1.25%: keep 98.75%
const FEE_DEN = 10000n;

/** Tokens sold through the curve, minus the 1.25% curve fee and the tx fee. */
function closeValueLamports(tokens: bigint, vt: bigint, vq: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt + tokens <= 0n || vq <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const net = (gross * FEE_NUM) / FEE_DEN;
  const value = net - txFee;
  return value > 0n ? value : 0n;
}

export function createStrategy(params: StrategyParams): Bot {
  // ---- per-run state, all driven by the batch stream only -----------------
  const tapes = new Map<string, CurveTape>();
  const positions = new Map<string, TrackedPosition>();
  const pendingSells = new Set<string>();
  const lastExitSlot = new Map<string, number>();
  const buySolByMint = new Map<string, bigint>();
  const roundTripped = new Set<string>();
  let fillsOwn = 0;
  let nextId = 1;

  // Probe round-trip state: at most one probe open at a time.
  let probeState: ProbeState = 'idle';
  let probeMint: string | null = null;
  let probeTokens = 0n;

  // Guardrail pacing clock: block_time of the first and latest events seen.
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let firstSlot: number | null = null;

  const txFeeOf = (state: BotState): bigint => state.txFeeLamports();

  function hasPendingBuy(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) return true;
    }
    return false;
  }

  function hasPendingOrder(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint) return true;
    }
    return false;
  }

  // ---- fills: fold this batch's resolutions into our tracking ------------
  function foldFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        // Harness close (_complete_ / _flatten_ / _writeoff_): the position is
        // gone. It still counts as a round trip if we bought >= 0.01 SOL there.
        if (positions.has(f.mint)) {
          positions.delete(f.mint);
          lastExitSlot.set(f.mint, f.slot);
        }
        pendingSells.delete(f.mint);
        if (probeMint === f.mint) {
          probeState = 'idle';
          probeMint = null;
          probeTokens = 0n;
        }
        const bought = buySolByMint.get(f.mint) ?? 0n;
        if (bought >= params.probeLamports) roundTripped.add(f.mint);
        continue;
      }
      if (f.status !== 'filled') {
        // Rejected / failed: nothing traded. A failed probe buy frees the probe
        // slot; a rejected sell leaves the position tracked for a retry.
        if (f.side === 'buy' && probeState === 'buyPending' && probeMint === f.mint) {
          probeState = 'idle';
          probeMint = null;
          probeTokens = 0n;
        }
        if (f.side === 'sell' && probeState === 'sellPending' && probeMint === f.mint) {
          probeState = 'bought';
        }
        if (f.side === 'sell') pendingSells.delete(f.mint);
        continue;
      }
      // Own fill.
      fillsOwn += 1;
      if (f.side === 'buy') {
        const prev = buySolByMint.get(f.mint) ?? 0n;
        buySolByMint.set(f.mint, prev + BigInt(f.quote_lamports));
        if (probeState === 'buyPending' && probeMint === f.mint) {
          probeState = 'bought';
          probeTokens = BigInt(f.token_amount);
        } else {
          positions.set(f.mint, { entrySlot: f.slot, peakValue: 0n, armed: false });
        }
      } else {
        // Sell filled.
        if (probeState === 'sellPending' && probeMint === f.mint) {
          probeState = 'idle';
          probeMint = null;
          probeTokens = 0n;
        } else {
          positions.delete(f.mint);
          lastExitSlot.set(f.mint, f.slot);
        }
        pendingSells.delete(f.mint);
        const bought = buySolByMint.get(f.mint) ?? 0n;
        if (bought >= params.probeLamports) roundTripped.add(f.mint);
      }
    }
  }

  // ---- tape: fold this batch's events in, in batch event order -----------
  function foldEvents(batch: Batch, tradedMints: string[], bigSellMints: Set<string>): void {
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const tape = tapes.get(e.mint) ?? { created: null, trades: [], complete: false };
        tape.created = e.slot;
        tape.complete = false;
        tapes.set(e.mint, tape);
      } else if (e.event === 'TradeEvent') {
        const tape = tapes.get(e.mint) ?? { created: null, trades: [], complete: false };
        tapes.set(e.mint, tape);
        tape.trades.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: BigInt(e.sol_amount),
          user: e.user,
          price: { n: BigInt(e.virtual_quote_reserves), d: BigInt(e.virtual_token_reserves) },
        });
        if (!tradedMints.includes(e.mint)) tradedMints.push(e.mint);
        if (!e.is_buy && BigInt(e.sol_amount) >= params.bigSellLamports) bigSellMints.add(e.mint);
      } else {
        // CompleteEvent: the curve is done; no more orders on it.
        const tape = tapes.get(e.mint) ?? { created: null, trades: [], complete: false };
        tape.complete = true;
        tapes.set(e.mint, tape);
      }
    }
  }

  function elapsedSeconds(batch: Batch): number {
    if (firstBlockTime !== null && lastBlockTime !== null && lastBlockTime > firstBlockTime) {
      return lastBlockTime - firstBlockTime;
    }
    if (firstSlot !== null) return ((batch.slot - firstSlot) * 2) / 5; // ~0.4s per slot
    return 0;
  }

  function pacingLags(batch: Batch): boolean {
    // Pace is 25 coins / 40 fills OVER 6 hours: once 6h of replay time have
    // passed the target is met and the pace line saturates — it must not keep
    // growing on a longer dev window (the dev dataset spans ~24h of block
    // time, which made v1/v2 probe ~4x too much and bleed fees). On the 6h
    // final window elapsed never exceeds windowSeconds, so this changes
    // nothing there.
    const elapsed = Math.min(elapsedSeconds(batch), params.windowSeconds);
    if (elapsed <= 0) return false;
    const coinsLag = roundTripped.size * params.windowSeconds < params.targetCoins * elapsed;
    const fillsLag = fillsOwn * params.windowSeconds < params.targetFills * elapsed;
    return coinsLag || fillsLag;
  }

  function pickProbeTarget(state: BotState): string | null {
    // First pass: fresh liquid curves we have never bought. Second pass: any
    // liquid curve not yet round-tripped. Insertion order keeps it deterministic.
    for (let pass = 0; pass < 2; pass++) {
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        if (curve.real_quote_reserves < params.probeMinRealSolLamports) continue;
        if (positions.has(mint) || pendingSells.has(mint)) continue;
        if (hasPendingOrder(state, mint)) continue;
        if (roundTripped.has(mint)) continue;
        if (pass === 0 && buySolByMint.has(mint)) continue;
        if (state.maxBuyLamports(mint) < params.probeLamports) continue;
        return mint;
      }
    }
    return null;
  }

  function evaluateEntry(state: BotState, batch: Batch, mint: string): bigint | null {
    const tape = tapes.get(mint);
    if (tape === undefined || tape.complete) return null;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return null;
    const created = tape.created ?? curve.created_slot;
    if (created === null || batch.slot - created < params.maturitySlots) return null;
    if (
      curve.real_quote_reserves < params.minRealSolLamports ||
      curve.real_quote_reserves > params.maxRealSolLamports
    ) {
      return null;
    }
    // Prune the tape to the longest lookback + 5 slots, then take the window.
    const pruneBefore = batch.slot - (params.windowSlots + 5);
    while (tape.trades.length > 0 && tape.trades[0].slot < pruneBefore) tape.trades.shift();
    const from = batch.slot - params.windowSlots;
    let start: Price | null = null;
    let high: Price | null = null;
    let low: Price | null = null;
    let current: Price | null = null;
    let netBuy = 0n;
    let totalBuy = 0n;
    const buyers = new Map<string, bigint>();
    for (const t of tape.trades) {
      if (t.slot < from) continue;
      if (start === null) start = t.price;
      if (high === null || t.price.n * high.d > high.n * t.price.d) high = t.price;
      if (low === null || t.price.n * low.d < low.n * t.price.d) low = t.price;
      current = t.price;
      if (t.isBuy) {
        netBuy += t.sol;
        totalBuy += t.sol;
        buyers.set(t.user, (buyers.get(t.user) ?? 0n) + t.sol);
      } else {
        netBuy -= t.sol;
      }
    }
    if (start === null || high === null || low === null || current === null) return null;
    // Run-up >= 12%, pullback >= 3% from the high, still >= 4% above the start.
    if (!priceGteScaled(high, start, BigInt(10000 + params.runupBps), 10000n)) return null;
    if (!priceLteScaled(current, high, BigInt(10000 - params.pullbackBps), 10000n)) return null;
    if (!priceGteScaled(current, start, BigInt(10000 + params.aboveStartBps), 10000n)) return null;
    // Bounce filter (v2): the dip must have bottomed — current price at least 2%
    // above the window low. Buying while still making new lows was the v1 leak.
    if (!priceGteScaled(current, low, 10200n, 10000n)) return null;
    // Buyers still present, and not one wallet doing all the buying.
    if (netBuy < params.minNetBuyLamports) return null;
    if (buyers.size < params.minBuyers) return null;
    let largest = 0n;
    for (const v of buyers.values()) if (v > largest) largest = v;
    if (totalBuy <= 0n || largest * 10000n > totalBuy * BigInt(params.maxLargestBuyerBps)) return null;
    // One open position per mint; 150-slot cooldown after an exit on it.
    if (positions.has(mint) || pendingSells.has(mint)) return null;
    if (hasPendingBuy(state, mint)) return null;
    const lastExit = lastExitSlot.get(mint);
    if (lastExit !== undefined && batch.slot - lastExit < params.cooldownSlots) return null;
    // Free slot: fewer than 5 committed positions and total cost < 0.25 SOL.
    if (state.committedPositionCount() >= params.maxOpenPositions) return null;
    let totalCost = 0n;
    for (const m of positions.keys()) {
      const h = state.positions.get(m);
      if (h !== undefined) totalCost += h.cost_lamports;
    }
    if (totalCost >= params.maxTotalCostLamports) return null;
    // Size: fixed stake, capped by the 1% reserve cap and by free cash.
    const txFee = txFeeOf(state);
    const freeCash = state.freeCashLamports();
    let buy = params.stakeLamports;
    const cap = state.maxBuyLamports(mint);
    if (buy > cap) buy = cap;
    const affordable = freeCash - txFee;
    if (buy > affordable) buy = affordable;
    if (buy < params.probeLamports) return null; // must stay a qualifying round trip
    return buy;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const canAdd = (): boolean => orders.length < maxOrders;

    // 1. Fold fills, then events (tape + traded mints + big sells).
    foldFills(batch);
    const tradedMints: string[] = [];
    const bigSellMints = new Set<string>();
    foldEvents(batch, tradedMints, bigSellMints);

    // Drop tracked positions the harness already closed without a sell fill.
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint) && !pendingSells.has(mint)) {
        positions.delete(mint);
        lastExitSlot.set(mint, batch.slot);
      }
    }

    // Marks for this batch (held / pending mints only), else curve reserves.
    const marks = new Map<string, Mark>();
    for (const m of batch.marks) marks.set(m.mint, m);
    const txFee = txFeeOf(state);

    // 2. Exits first: sell the whole position on the first trigger that fires.
    for (const [mint, pos] of positions) {
      if (!canAdd()) break;
      if (pendingSells.has(mint)) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined) continue;
      const curve = state.curves.get(mint);
      const mark = marks.get(mint);
      const vt = mark !== undefined ? BigInt(mark.virtual_token_reserves) : curve?.virtual_token_reserves ?? 0n;
      const vq = mark !== undefined ? BigInt(mark.virtual_quote_reserves) : curve?.virtual_quote_reserves ?? 0n;
      const value = closeValueLamports(holding.token_amount, vt, vq, txFee);
      const cost = holding.cost_lamports;
      if (value > pos.peakValue) pos.peakValue = value;
      if (value * 10000n >= cost * BigInt(params.trailArmBps)) pos.armed = true;
      const stopLoss = value * 10000n <= cost * BigInt(params.stopLossBps);
      const takeProfit = value * 10000n >= cost * BigInt(params.takeProfitBps);
      const trailing =
        pos.armed && value * 10000n <= pos.peakValue * BigInt(10000 - params.trailDropBps);
      const bigSell = bigSellMints.has(mint);
      const timedOut =
        batch.slot - pos.entrySlot >= params.maxHoldSlots &&
        value * 10000n < cost * BigInt(params.holdKeepUpBps);
      if (stopLoss || takeProfit || trailing || bigSell || timedOut) {
        orders.push({
          side: 'sell',
          client_id: `s${nextId++}`,
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: params.sellSlippageBps,
        });
        pendingSells.add(mint);
      }
    }

    // 3. Probe sells: sell a landed probe whole as soon as we can.
    if (probeState === 'bought' && probeMint !== null && probeTokens > 0n && canAdd()) {
      const holding = state.positions.get(probeMint);
      const tokens = holding !== undefined ? holding.token_amount : probeTokens;
      if (tokens > 0n) {
        orders.push({
          side: 'sell',
          client_id: `ps${nextId++}`,
          mint: probeMint,
          token_amount: tokens,
          max_slippage_bps: params.sellSlippageBps,
        });
        probeState = 'sellPending';
      }
    }

    // 4. Entries and probe buys, in batch event order.
    for (const mint of tradedMints) {
      if (!canAdd()) break;
      const buy = evaluateEntry(state, batch, mint);
      if (buy === null) continue;
      orders.push({
        side: 'buy',
        client_id: `b${nextId++}`,
        mint,
        quote_lamports: buy,
        max_slippage_bps: params.buySlippageBps,
      });
    }
    if (probeState === 'idle' && pacingLags(batch) && canAdd()) {
      const target = pickProbeTarget(state);
      if (target !== null) {
        const freeCash = state.freeCashLamports();
        const affordable = freeCash - txFee;
        let buy = params.probeLamports;
        const cap = state.maxBuyLamports(target);
        if (buy > cap) buy = cap;
        if (buy > affordable) buy = affordable;
        if (buy >= params.probeLamports) {
          orders.push({
            side: 'buy',
            client_id: `pb${nextId++}`,
            mint: target,
            quote_lamports: buy,
            max_slippage_bps: params.buySlippageBps,
          });
          probeState = 'buyPending';
          probeMint = target;
          probeTokens = 0n;
        }
      }
    }

    return orders;
  }

  return {
    onHello(_state: BotState): void {
      // Hello already built BotState (capital, caps, latency, fees). Nothing to
      // seed: decisions come only from the batch stream.
    },
    onBatch,
    onDone(_state: BotState): void {
      // Final account already flattened by the harness; nothing to send.
    },
  };
}
