// Entry time frame selection. All bots decide on closed candles; the frame decides how often and how
// large the moves are relative to trading costs.
//
// Maths. A trade risks R = stopAtr x ATR% of price and pays c = round-trip fees + slippage. With reward
// multiple RR and win rate p, the expectancy in R units is
//     E = p*RR - (1-p) - s          with  s = c / R   (the share of one R eaten by costs)
// so the break-even win rate is (1 + s) / (1 + RR). Shorter frames have a smaller ATR%, a smaller R,
// hence a larger s. "auto" picks the SHORTEST frame whose cost share s stays below MAX_COST_SHARE_OF_RISK,
// which gives the most signals the costs can afford, and falls back to the longest frame otherwise.
import type { Candle } from "@/components/BotChart";
import { BOT_TAKER_FEE_RATE, computeATR } from "./bot-strategy";
import { inferIntervalMs } from "./trend-strategy";

export const BASE_FRAME_MINUTES = 5;
export const CANDIDATE_FRAMES = [5, 15, 60] as const;
export const ENTRY_SLIPPAGE = 0.0002; // per side
export const MAX_COST_SHARE_OF_RISK = 0.25;
export const MIN_FRAME_CANDLES = 60; // closed candles needed (EMA50 + warm-up)
export type FramePreference = "auto" | 5 | 15 | 60;

export function roundTripCostFraction(feeRate = BOT_TAKER_FEE_RATE, slippage = ENTRY_SLIPPAGE) {
  return 2 * (feeRate + slippage);
}

/** Break-even win rate for reward multiple `rr` when costs eat `costShare` of one R. */
export function breakEvenWinRate(rr: number, costShare: number) {
  return (1 + costShare) / (1 + rr);
}

/** Stop distance (price units) never tighter than what keeps costs <= MAX_COST_SHARE_OF_RISK of R. */
export function costAwareStopDistance(price: number, atr: number, stopAtr: number) {
  const floor = (price * roundTripCostFraction()) / MAX_COST_SHARE_OF_RISK;
  return Math.max(atr * stopAtr, floor);
}

/** Aggregate base candles into `targetMinutes` buckets aligned to the epoch; drops an incomplete first bucket. */
export function aggregateCandles(base: Candle[], targetMinutes: number): Candle[] {
  const bucketMs = targetMinutes * 60_000;
  const baseMs = inferIntervalMs(base, BASE_FRAME_MINUTES * 60_000);
  if (bucketMs <= baseMs) return base.map((c) => ({ ...c }));
  const out: Candle[] = [];
  for (const c of base) {
    const start = Math.floor(c.t / bucketMs) * bucketMs;
    const last = out[out.length - 1];
    if (last && last.t === start) {
      last.h = Math.max(last.h, c.h);
      last.l = Math.min(last.l, c.l);
      last.c = c.c;
      last.v += c.v;
    } else {
      out.push({ t: start, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
    }
  }
  if (out.length && base.length && base[0].t > out[0].t) out.shift(); // first bucket started before our data
  return out;
}

export interface FrameEvaluation {
  frameMinutes: number;
  closedCandles: number;
  atrPct: number;
  costShare: number;
  usable: boolean;
}

export function evaluateFrames(base: Candle[], stopAtr = 2, now = Date.now()): FrameEvaluation[] {
  const cost = roundTripCostFraction();
  return CANDIDATE_FRAMES.map((frameMinutes) => {
    const agg = aggregateCandles(base, frameMinutes);
    const ms = frameMinutes * 60_000;
    const last = agg.length && agg[agg.length - 1].t + ms <= now ? agg.length - 1 : agg.length - 2;
    const closedCandles = Math.max(0, last + 1);
    if (last < MIN_FRAME_CANDLES - 1) {
      return { frameMinutes, closedCandles, atrPct: Number.NaN, costShare: Number.NaN, usable: false };
    }
    const atr = computeATR(agg, 14)[last];
    const atrPct = atr / agg[last].c;
    const costShare = cost / (stopAtr * atrPct);
    return { frameMinutes, closedCandles, atrPct, costShare, usable: Number.isFinite(costShare) && costShare > 0 };
  });
}

export function resolveFrame(base: Candle[], preference: FramePreference = "auto", stopAtr = 2, now = Date.now()) {
  const evaluations = evaluateFrames(base, stopAtr, now);
  const usable = evaluations.filter((e) => e.usable);
  let chosen: FrameEvaluation | undefined;
  if (preference !== "auto") chosen = usable.find((e) => e.frameMinutes === preference);
  if (!chosen) chosen = usable.find((e) => e.costShare <= MAX_COST_SHARE_OF_RISK) ?? usable[usable.length - 1];
  const frameMinutes = chosen?.frameMinutes ?? 15;
  return {
    frameMinutes,
    auto: preference === "auto",
    evaluation: chosen ?? null,
    candles: aggregateCandles(base, frameMinutes),
  };
}

export function parseFramePreference(value: unknown): FramePreference {
  const n = Number(value);
  return n === 5 || n === 15 || n === 60 ? n : "auto";
}
