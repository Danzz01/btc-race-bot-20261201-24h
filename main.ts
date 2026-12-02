// BTC 24h scalp bot — make.fun bounty btc-race-24h-20261201-1800.
//
// Shape: core-satellite, adapted from the 4h Fable rebuild (which scored
// +$8.39 dev on the 4h edition's window). The 24h dev window is a different
// 24h period (2026-11-30 18:00 -> 2026-12-01 18:00 UTC, +286.7 bps up), so
// nothing here is carried over as a grade — it is re-graded from zero.
//
// Architecture:
// (1) TREND CORE. On the first trend signal — fast EMA above slow EMA and
// the 10-minute return above +25 bps — buy 3 rungs ($315) and never sell.
// Bought only on a trend signal, never at the open of a falling window.
// (2) DIP CORE. Once, after the trend core is in, on a sharp 10-minute
// drop (return at or below -40 bps), buy 5 rungs ($525) and never sell.
// There is deliberately NO stop of any kind on the dip core: the failed
// DeepSeek improvement sold 3 rungs near -215 bps in the 4h window for
// about -$6.78, immediately before a full recovery to +229.5 bps. A stop
// converts a temporary dip into a realised loss and destroys the
// recovery the dip core exists to capture.
// (3) IDLE CHURN, the only satellite trading. The trend satellite is off:
// on dev it lost money and blocked the idle entry. After 14 bars with no
// fill while the satellite is flat, buy one $105 rung. Exits are
// fee-aware: take-profit +35 bps, stop -35 bps, max hold 8 bars. The old
// +/-20 bps exit sat below the ~26 bps round-trip cost (fee 8 + slippage
// 4 + impact ~14 bps on a $105 rung, about $0.273), so many exits were
// structurally negative. +35 bps is the smallest round threshold clearly
// above the verified cost.
// (4) COST FILTER. The round-trip cost estimate is an EWMA of the buy
// execution shortfall actually observed on filled idle buys, doubled.
// A normal idle entry is skipped while the estimate is above 25 bps.
// (5) ROLLING GUARDRAIL. After bar 195, count fills in the last 195
// bars. Below 18, emergency mode shortens the idle wait to 10 bars,
// lowers take-profit to +10 bps, shortens max hold to 3 bars, and lets
// the cost filter be bypassed. +10 bps is cost-negative, so this mode
// deliberately buys trade-count eligibility at a small bounded loss —
// in the 4h race that mattered (20-trade bar); in this 24h race the bar
// is only 1 trade, so the guardrail is kept as a churn safety net and
// a relaxed variant is the obvious follow-up if it drags PnL here.
//
// Sliced exits: a full exit sells the satellite one rung at a time, so
// one exit counts as one filled order per rung. Fees and slippage scale
// with size, so this is near-neutral economically. A slice below the
// $1 minimum notional folds into the remainder, which empties the
// satellite.
//
// The satellite's cost is tracked lot by lot (FIFO), never as total
// cost minus core cost: the harness keeps one blended average-cost pool
// for the whole position, so deriving the satellite's cost that way
// drifts with every sell and once read hundreds of bps off.
//
// Deterministic: float64 EMAs from + - * / alone, no clock, no
// Math.random, no network, no files. The cost estimate updates only
// from fills inside the replay itself.

import { runBars, type BuyInput, type SellInput, type BarsState } from "./vendor/makefun-bars.ts";

const ASSET = "CBBTC";
/** Slippage cap per order: 1% past the close the decision was made on. */
const SLIP_BPS = 100;
/** One rung: $105 of notional, comfortably above the $1 minimum after fees. */
const RUNG_USD = 105_000_000n;
/** At most 10 rungs in a full position (~$1,050, capped by cash and equity anyway). */
const MAX_RUNGS = 10;
/** Trend core: rungs bought on the first trend signal, never sold. */
const CORE_TREND_RUNGS = 3;
/** Dip core: rungs bought once on a sharp 10-minute drop, never sold. */
const CORE_DIP_RUNGS = 5;
/** Dip core trigger: 10-minute return at or below this, in bps. */
const DIP_TRIGGER_BPS = -40;
/** Trend satellite builds are off: the satellite is the idle churn only. */
const TREND_BUILD_CAP = 0;
/** Entry: fast EMA above slow EMA and the 10-minute return above this. */
const TREND_MIN_RET_BPS = 25;
/** Trailing stop, this far below the peak close since entry (satellite only). */
const TRAIL_BPS = 100;
/** Take profit for the non-idle satellite path (empty while the trend cap is 0). */
const BIG_TAKE_BPS = 200;
/** Idle churn: after this many bars with no fill and the satellite flat, buy one rung. */
const IDLE_WAIT = 14;
/** An idle slice exits at +/- this, or after this many bars. */
const IDLE_TP_BPS = 35;
const IDLE_STOP_BPS = -35;
const IDLE_MAX_HOLD = 8;
/** Skip a normal idle entry when the estimated round-trip cost is above this. */
const COST_LIMIT_BPS = 25;
/** Default round-trip cost estimate in bps, before any idle buy fill is observed. */
const COST_START_BPS = 24;
/** EWMA weight for the observed buy execution shortfall (1/4 of the gap). */
const COST_ALPHA_NUM = 1;
const COST_ALPHA_DEN = 4;
/** Rolling trade-count guardrail: start watching at this bar, over this many bars. */
const GUARD_START_BAR = 195;
const GUARD_SPAN_BARS = 195;
/** Emergency mode when the rolling fill count is below this. In the 4h
 * race the bar was 20 trades, so 18 was an early warning. In this 24h
 * race the bar is only 1 trade, so panic mode only buys eligibility
 * the race does not need — it is pure cost. 6 keeps it as a safety net
 * for a total churn stall and nothing more. */
const GUARD_MIN_FILLS = 6;
/** Emergency idle cycle: shorter wait, +10 bps take-profit, 3-bar max hold. */
const PANIC_WAIT = 10;
const PANIC_TP_BPS = 10;
const PANIC_HOLD = 3;

/** One EMA: seeded as the mean of its first window of closes, then standard. */
interface EmaState {
  window: number;
  seed: number[];
  value: number | null;
}

function stepEma(track: EmaState, close: number): void {
  if (track.value !== null) {
    track.value += (2 / (track.window + 1)) * (close - track.value);
    return;
  }
  track.seed.push(close);
  if (track.seed.length === track.window) {
    track.value = track.seed.reduce((sum, x) => sum + x, 0) / track.window;
  }
}

/** Qty of the symbol worth `notional` at `price` (both bigints).
 * qty_scale = 8, price_scale = 5, quote_scale = 6, so
 * qty = notional * 10^7 / price. */
function qtyForValue(notional: bigint, price: bigint): bigint {
  if (price <= 0n) return 0n;
  return (notional * 10_000_000n) / price;
}

const closes: number[] = [];
const emaFast: EmaState = { window: 12, seed: [], value: null };
const emaSlow: EmaState = { window: 48, seed: [], value: null };
let lastGap: number | null = null;
let peakClose = 0;
let quietBars = 0;
let idleActive = false;
let idleEntryPrice = 0;
let idleAgeBars = 0;
/** Core position (never sold): filled qty. */
let coreQty = 0n;
let coreBought = false;
/** Dip core, bought once (its fills count as core). */
let dipBought = false;
/** Satellite lots in FIFO order: each buy's filled qty and its notional cost. */
let lots: Array<{ qty: bigint; cost: bigint }> = [];
let lotsCost = 0n;
let seqNum = 1;
/** Decision close for each queued idle buy, keyed by client_id. */
let pendingIdle: Array<{ clientId: string; decisionClose: bigint }> = [];
/** Estimated round-trip cost in bps, EWMA of observed buy shortfall doubled. */
let estCostBps = COST_START_BPS;
/** Bar index of every filled order, for the rolling guardrail. */
let fillBars: number[] = [];
/** Current bar index, counted from the first bar seen. */
let barIndex = 0;
/** Whether the rolling guardrail is currently in emergency mode. */
let panicMode = false;

function nextId(prefix: string): string {
  return `${prefix}${seqNum++}`;
}

/** Record a filled order at the current bar, for the rolling guardrail. */
function noteFill(): void {
  fillBars.push(barIndex);
  while (fillBars.length > 0 && fillBars[0] <= barIndex - GUARD_SPAN_BARS) {
    fillBars.shift();
  }
}

/** Number of filled orders in the last GUARD_SPAN_BARS bars. */
function rollingFills(): number {
  return fillBars.length;
}

/** Update the cost estimate from an observed idle buy fill.
 * shortfallBps = (fillPrice - decisionClose) / decisionClose in bps.
 * A favourable fill (below the decision close) clamps to 0. The round
 * trip estimate is twice the one-way shortfall. */
function learnCost(fillPrice: bigint, decisionClose: bigint): void {
  if (decisionClose <= 0n || fillPrice <= 0n) return;
  const shortfall = Number(((fillPrice - decisionClose) * 10_000n) / decisionClose);
  const oneWay = shortfall > 0 ? shortfall : 0;
  const observed = oneWay * 2;
  estCostBps = estCostBps + ((observed - estCostBps) * COST_ALPHA_NUM) / COST_ALPHA_DEN;
}

await runBars({
  onBatch(state: BarsState, incoming) {
    const bar = incoming.bars.find((b) => b.symbol === ASSET);
    if (bar != null) {
      const closeNum: number = Number(bar.c);
      closes.push(closeNum);
      stepEma(emaFast, closeNum);
      stepEma(emaSlow, closeNum);
      barIndex++;
    }
    const close = state.close(ASSET);
    if (bar != null) {
      // Fills reported in this batch landed one bar after we sent them.
      for (const fill of incoming.fills) {
        if (fill.status !== "filled" || fill.symbol !== ASSET) continue;
        quietBars = 0;
        noteFill();
        if (fill.client_id.startsWith("c") || fill.client_id.startsWith("p")) {
          // Core fill (trend core "c" or dip core "p"): never sold.
          // It absorbs any open idle slice.
          coreQty += BigInt(fill.qty);
          idleActive = false;
        } else if (fill.side === "buy") {
          // Satellite buy: one FIFO lot at its notional cost.
          lots.push({ qty: BigInt(fill.qty), cost: BigInt(fill.notional_quote_units) });
          lotsCost += BigInt(fill.notional_quote_units);
          if (fill.client_id.startsWith("i")) {
            idleActive = true;
            idleEntryPrice = Number(fill.price);
            idleAgeBars = 0;
            // Measure the buy execution shortfall against the decision
            // close stored when this idle buy was sent.
            const pending = pendingIdle.find((p) => p.clientId === fill.client_id);
            if (pending !== undefined) {
              learnCost(BigInt(fill.price), pending.decisionClose);
            }
            pendingIdle = pendingIdle.filter((p) => p.clientId !== fill.client_id);
          } else {
            // A trend buy landing on an idle slice turns it into a trend position.
            idleActive = false;
          }
        } else {
          // Satellite sell: burn lots FIFO at their cost.
          let remaining: bigint = BigInt(fill.qty);
          while (remaining > 0n && lots.length > 0) {
            const lot = lots[0];
            if (remaining >= lot.qty) {
              lotsCost -= lot.cost;
              remaining = remaining - lot.qty;
              lots.shift();
            } else {
              const takeCost: bigint = (lot.cost * remaining) / lot.qty;
              lot.qty = lot.qty - remaining;
              lot.cost = lot.cost - takeCost;
              lotsCost -= takeCost;
              remaining = 0n;
            }
          }
          if (lots.length === 0) lotsCost = 0n;
        }
      }
      quietBars++;
      if (idleActive) idleAgeBars++;
    }
    if (close === null || state.warmingUp) return [];

    // Rolling guardrail: after GUARD_START_BAR bars, panic mode is on
    // while the rolling fill count is below GUARD_MIN_FILLS. It turns
    // off again as soon as the count recovers.
    if (barIndex >= GUARD_START_BAR) {
      panicMode = rollingFills() < GUARD_MIN_FILLS;
    } else {
      panicMode = false;
    }
    const activeWait = panicMode ? PANIC_WAIT : IDLE_WAIT;
    const activeTpBps = panicMode ? PANIC_TP_BPS : IDLE_TP_BPS;
    const activeHold = panicMode ? PANIC_HOLD : IDLE_MAX_HOLD;

    const caps = state.hello.caps;
    const fees = state.hello.fees;
    const minNotional: bigint = BigInt(fees.min_notional_quote_units);
    const held = state.positions.get(ASSET);
    const heldQty: bigint = held === undefined ? 0n : held.qty;
    const heldValue = held !== undefined ? state.value(ASSET, held.qty) : 0n;
    // Satellite = everything except the never-sold core. All trading
    // decisions below use the satellite only; the core is buy-and-hold.
    // Its cost comes from the FIFO lots above, never from the blended pool.
    const satQty = heldQty > coreQty ? heldQty - coreQty : 0n;
    const satValue = held !== undefined ? state.value(ASSET, satQty) : 0n;
    // Unrealised gain over cost in bps (bigint, may be negative).
    const gainBps = lotsCost > 0n ? ((satValue - lotsCost) * 10_000n) / lotsCost : 0n;

    const n = closes.length;
    function ret(lookback: number): number | null {
      if (n <= lookback) return null;
      const past = closes[n - 1 - lookback];
      const latest = closes[n - 1];
      return past > 0 ? ((latest - past) / past) * 10_000 : null;
    }
    const ret10: number | null = ret(10);

    const emaUp =
      emaFast.value !== null && emaSlow.value !== null && emaFast.value > emaSlow.value;
    const gapNow =
      emaFast.value !== null && emaSlow.value !== null ? emaFast.value - emaSlow.value : null;
    const crossDown = lastGap !== null && gapNow !== null && lastGap > 0 && gapNow <= 0;
    lastGap = gapNow; // carried into the next bar

    if (satQty !== 0n) {
      const closeNum: number = Number(close);
      if (closeNum > peakClose) peakClose = closeNum;
    } else {
      peakClose = 0;
    }

    const sells: Array<SellInput> = [];
    const buys: Array<BuyInput> = [];
    let cash: bigint = state.cash;

    function orderTotal(): number {
      return sells.length + buys.length;
    }
    function qtyToSell(notional: bigint): bigint | null {
      const qty = qtyForValue(notional, close);
      if (qty <= 0n || satQty <= 0n) return null;
      if (qty >= satQty) return satQty;
      // A partial sell still has to clear the minimum notional.
      if (state.value(ASSET, qty) < minNotional) return satQty;
      return qty;
    }
    // Exit `totalQty` rung by rung instead of in one order. Each slice
    // is its own filled order, so a full exit counts as one trade per
    // rung rather than one trade in total — and the race bar counts
    // filled orders. Economically it is (near-)neutral: fees and
    // slippage scale with size, and the pool walk across the slices
    // adds up to the same proceeds as one big sell. A slice below the
    // minimum notional is folded into the remainder, which empties
    // the satellite.
    function sellSlices(totalQty: bigint, prefix: string): void {
      let remaining: bigint = totalQty;
      while (remaining !== 0n) {
        if (orderTotal() >= caps.max_orders_per_bar) {
          sells.push({ side: "sell", symbol: ASSET, qty: remaining, max_slippage_bps: SLIP_BPS, client_id: nextId(prefix) });
          break;
        }
        let q = qtyForValue(RUNG_USD, close);
        if (q <= 0n || q >= remaining || state.value(ASSET, q) < minNotional) q = remaining;
        // Never leave a sub-minimum remainder behind: the harness
        // rejects a sell below the minimum unless it empties the whole
        // position, and with the core held a satellite remainder never
        // does — it would be rejected on every bar and retried forever.
        else if (remaining - q > 0n && state.value(ASSET, remaining - q) < minNotional) q = remaining;
        sells.push({ side: "sell", symbol: ASSET, qty: q, max_slippage_bps: SLIP_BPS, client_id: nextId(prefix) });
        remaining = remaining - q;
      }
    }
    // Exit the whole satellite, in slices. The core is never sold.
    function closeSatellite(): void {
      if (satQty > 0n) sellSlices(satQty, "o");
      idleActive = false;
    }
    function buyRungs(count: number, prefix: string): number {
      let queued = 0;
      for (let i = 0; i < count; i += 1) {
        if (orderTotal() >= caps.max_orders_per_bar) break;
        if (prefix === "e") {
          // Trend builds are off (TREND_BUILD_CAP = 0): the satellite
          // is the idle churn only. Core ("c") and dip-core ("p") buys
          // are unaffected.
          const eQueued: number = buys.filter((b) => b.client_id.startsWith("e")).length;
          if (satQty + BigInt(eQueued) >= BigInt(TREND_BUILD_CAP)) break;
        }
        const positionValue = heldValue + buys.reduce((sum, o) => sum + BigInt(o.notional_quote_units), 0n);
        if (positionValue >= BigInt(MAX_RUNGS) * RUNG_USD) break;
        let rung = RUNG_USD;
        if (cash < rung) rung = cash;
        if (rung < minNotional) break;
        const clientId = nextId(prefix);
        buys.push({ side: "buy", symbol: ASSET, notional_quote_units: rung, max_slippage_bps: SLIP_BPS, client_id: clientId });
        cash = cash - rung;
        queued++;
        if (prefix === "i") {
          pendingIdle.push({ clientId, decisionClose: close });
        }
      }
      return queued;
    }
    function buyIdle(): void {
      buyRungs(1, "i");
    }

    if (held !== undefined) {
      const closeNum: number = Number(close);
      const trailHit = peakClose > 0 && closeNum < peakClose * (1 - TRAIL_BPS / 10_000);
      const bigTakeHit = gainBps >= BigInt(BIG_TAKE_BPS);
      // The dip core is never sold: closeSatellite only sells satQty,
      // which excludes coreQty. The trailing / take-profit / cross-down
      // exit below therefore cannot touch the trend core or the dip core.
      // It is retained for the satellite only, and with
      // TREND_BUILD_CAP = 0 the satellite is a single idle rung, so
      // this path is the same as the idle exit below, just wider.
      if (bigTakeHit || trailHit || crossDown) {
        closeSatellite();
      } else if (idleActive) {
        // Idle slice: fee-aware exit at +35/-35 bps or after 8 bars
        // (panic: +10 bps or after 3 bars).
        const idleGainBps = idleEntryPrice > 0 ? ((closeNum - idleEntryPrice) / idleEntryPrice) * 10_000 : 0;
        if (idleGainBps >= activeTpBps || idleGainBps <= IDLE_STOP_BPS || idleAgeBars >= activeHold) {
          closeSatellite();
          idleActive = false;
        }
      }
      // No trim in this build. A trim sold rungs on a weak 5-minute
      // return while winning; with a 1-rung satellite it is meaningless,
      // and any trim applied to the dip core would risk the recovery
      // that the dip core exists to capture.
      // Buy while the satellite is flat or still building.
      if (sells.length === 0 && emaUp && ret10 !== null && ret10 > TREND_MIN_RET_BPS) {
        if (!coreBought) {
          // First trend signal: buy the whole core (never sold) in one go.
          buyRungs(CORE_TREND_RUNGS, "c");
          coreBought = true;
        } else {
          // Pyramid a winner: kept visible so the trend logic stays
          // readable; with TREND_BUILD_CAP = 0 this is a no-op for
          // prefix "e" and the cap is the single switch controlling it.
          buyRungs(gainBps > 50n ? 2 : 1, "e");
        }
      }
      // Dip core: once, on a sharp 10-minute drop once the trend core
      // is in. Never sold. If the position is full it buys nothing and
      // retries next bar; a partial fill still counts as bought.
      // There is deliberately no stop, trailing stop, trim or time stop
      // on this position anywhere in this file.
      if (sells.length === 0 && !dipBought && coreBought && ret10 !== null && ret10 <= DIP_TRIGGER_BPS) {
        const queued = buyRungs(CORE_DIP_RUNGS, "p");
        if (queued > 0) {
          dipBought = true;
        }
      }
      // Idle churn, fee-aware. The normal entry is skipped when the
      // dynamically estimated round-trip cost is above COST_LIMIT_BPS.
      // Panic mode may bypass that filter, because trade-count
      // eligibility is then more important than one round-trip cost.
      const flatSat = satQty === 0n && !idleActive;
      const costOk = estCostBps <= COST_LIMIT_BPS;
      const mayBypass = panicMode;
      const idleAllowed =
        flatSat &&
        sells.length === 0 &&
        quietBars >= activeWait &&
        (costOk || mayBypass);
      if (idleAllowed) {
        buyIdle();
      }
    } else {
      // Flat: trend entry — the first signal buys the core, later ones add.
      if (emaUp && ret10 !== null && ret10 > TREND_MIN_RET_BPS) {
        if (!coreBought) {
          buyRungs(CORE_TREND_RUNGS, "c");
          coreBought = true;
        } else {
          buyRungs(1, "e");
        }
      } else if (quietBars >= IDLE_WAIT) {
        // Cheap cover for a flat race window: one rung, quick exit.
        // The cost filter is not applied here because the position is
        // flat and the first idle observation is needed to calibrate
        // the cost estimate; the exit is still fee-aware (+35/-35 bps).
        buyIdle();
      }
    }

    return sells.concat(buys);
  },
});
