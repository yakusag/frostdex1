import type { Candle } from "@/components/BotChart";

const TREND_CANDLE_INTERVAL_MS = 15 * 60 * 1000;

export function normalizeTrendParameter(value: unknown, fallback: number) {
  if (typeof value === "string" && value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(5, Math.max(1, parsed));
}

/**
 * Candle interval inferred from the data: the smallest positive gap between the last candles.
 * (The smallest, because markets with no trades in a period skip candles and leave bigger gaps.)
 */
export function inferIntervalMs(candles: Candle[], fallback = TREND_CANDLE_INTERVAL_MS) {
  let best = Number.POSITIVE_INFINITY;
  for (let i = Math.max(1, candles.length - 12); i < candles.length; i++) {
    const gap = candles[i].t - candles[i - 1].t;
    if (gap > 0 && gap < best) best = gap;
  }
  return Number.isFinite(best) ? best : fallback;
}

export function getLastClosedTrendCandleIndex(
  candles: Candle[],
  now = Date.now(),
) {
  const lastIndex = candles.length - 1;
  if (lastIndex < 0) return lastIndex;

  return candles[lastIndex].t + inferIntervalMs(candles) <= now
    ? lastIndex
    : lastIndex - 1;
}
