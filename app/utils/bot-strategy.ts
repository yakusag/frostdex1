import type { Candle } from "@/components/BotChart";

export function getBasePrecisionFromTick(value: unknown): number {
  const tick = Number(value);
  if (!Number.isFinite(tick) || tick <= 0) return Number.NaN;
  const text = tick.toString().toLowerCase();
  const [coefficient, exponentText] = text.split("e");
  const decimals = coefficient.includes(".")
    ? coefficient.length - coefficient.indexOf(".") - 1
    : 0;
  const exponent = exponentText ? Number(exponentText) : 0;
  return Math.max(0, decimals - exponent);
}

export const BOT_TAKER_FEE_RATE = 0.0005;
export const BOT_MAINTENANCE_MARGIN_RATE = 0.005;

export function normalizeSimulationLeverage(value: unknown) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 1;
  return Math.min(10, Math.max(1, parsed));
}

// Share of the remaining allocation a bot uses as margin for one position. Keep in sync with the
// sizing in app/pages/bot/Index.tsx (trend 25%, rotation/signal/grid 15%, sniper 10%).
export const BOT_POSITION_MARGIN_SHARE: Record<string, number> = {
  trend: 0.25,
  rotation: 0.15,
  signal: 0.15,
  grid: 0.15,
  sniper: 0.1,
};

/**
 * Smallest allocation at which a bot can open a position. A bot only uses a share of its allocation
 * per position, and an order below the exchange minimum notional is dropped, so a small allocation at
 * 1x leverage (the default) can never trade. DCA is sized by its per-buy `amount`, not a share.
 * Returns 0 when the strategy has no such requirement.
 */
export function getMinimumAllocationToTrade(
  strategy: string,
  leverage: number,
  minOrderNotional: number,
  dcaAmount?: number,
) {
  const lev = normalizeSimulationLeverage(leverage);
  const marginPerNotional = 1 / lev + BOT_TAKER_FEE_RATE;
  if (!(minOrderNotional > 0)) return 0;
  const minMargin = minOrderNotional * marginPerNotional;
  if (strategy === "dca") {
    return Number.isFinite(dcaAmount) && (dcaAmount as number) >= minMargin ? 0 : minMargin;
  }
  const share = BOT_POSITION_MARGIN_SHARE[strategy];
  return share ? minMargin / share : 0;
}

export function getRemainingBotBudget(
  investment: number,
  realizedPnl: number,
  unrealizedPnl = 0,
) {
  if (
    !Number.isFinite(investment) ||
    investment <= 0 ||
    !Number.isFinite(realizedPnl) ||
    !Number.isFinite(unrealizedPnl)
  ) {
    return 0;
  }
  return Math.min(
    investment,
    Math.max(0, investment + realizedPnl + unrealizedPnl),
  );
}

export function getLongLiquidationPrice(entryPrice: number, leverage: number) {
  if (leverage <= 1) return 0;
  return (entryPrice * (1 - 1 / leverage)) / (1 - BOT_MAINTENANCE_MARGIN_RATE);
}

export interface SignalParameters {
  rsiPeriod?: number;
  rsiOversold?: number;
  rsiOverbought?: number;
  emaFast?: number;
  emaSlow?: number;
}

export interface SniperAlert {
  kind: "PUMP" | "DUMP";
  symbol: string;
  price: number;
  changePct: number;
  volumeRatio: number;
  candleTime: number;
}

export const SNIPER_DEFAULT_THRESHOLDS = {
  // Use a meaningful 1-hour impulse and relative-volume confirmation.
  // The previous 8% / 3x thresholds rarely fired on 15-minute candles.
  pumpPct: 2.5,
  dumpPct: 2,
  volumeMultiplier: 1.5,
};

export function getSniperAlert(
  symbol: string,
  candles: Candle[],
  index: number,
  thresholds = SNIPER_DEFAULT_THRESHOLDS,
): SniperAlert | null {
  if (index < 50 || index >= candles.length) return null;
  const current = candles[index];
  const baseline = candles[index - 4]?.c;
  const averageVolume =
    candles.slice(index - 20, index).reduce((total, candle) => total + Math.max(0, candle.v), 0) / 20;
  const candleRange = current.h - current.l;
  if (!Number.isFinite(baseline) || baseline <= 0 || !Number.isFinite(current.v) || averageVolume <= 0 || candleRange <= 0) return null;
  const volumeRatio = current.v / averageVolume;
  if (volumeRatio < thresholds.volumeMultiplier) return null;
  const changePct = ((current.c - baseline) / baseline) * 100;
  const recentHigh = Math.max(...candles.slice(index - 4, index + 1).map((c) => c.h));
  const drawdownPct = ((current.c - recentHigh) / recentHigh) * 100;
  const ema20 = computeEMA(candles, 20);
  const ema50 = computeEMA(candles, 50);
  const rsi = computeRSI(candles, 14);
  const atr = computeATR(candles, 14)[index];
  if (!Number.isFinite(atr) || atr <= 0) return null;
  const closeLocation = (current.c - current.l) / candleRange;
  const risingTrend = ema20[index] > ema50[index] && ema20[index] >= ema20[index - 3];
  const fallingTrend = ema20[index] < ema50[index] && ema20[index] <= ema20[index - 3];
  const notOverextended = current.c <= ema20[index] + atr * 1.8;
  if (changePct >= thresholds.pumpPct && risingTrend && notOverextended && rsi[index] >= 52 && rsi[index] <= 78 && current.c > current.o && closeLocation >= 0.65) {
    return { kind: "PUMP", symbol, price: current.c, changePct, volumeRatio, candleTime: current.t };
  }
  if (drawdownPct <= -thresholds.dumpPct && fallingTrend && rsi[index] <= 48 && current.c < current.o && closeLocation <= 0.35 && current.c < candles[index - 1].c) {
    return { kind: "DUMP", symbol, price: current.c, changePct: drawdownPct, volumeRatio, candleTime: current.t };
  }
  return null;
}

export function computeRSI(candles: Candle[], period = 14): number[] {
  const rsi: number[] = Array(candles.length).fill(50);
  if (candles.length < period + 1) return rsi;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const change = candles[i].c - candles[i - 1].c;
    if (change > 0) gainSum += change;
    else lossSum -= change;
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  // The seed already contains the first `period` changes (indices 1..period), so
  // Wilder smoothing starts at period + 1; starting at `period` counted that change twice.
  rsi[period] =
    avgLoss === 0
      ? avgGain === 0
        ? 50
        : 100
      : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < candles.length; i++) {
    const change = candles[i].c - candles[i - 1].c;
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    rsi[i] =
      avgLoss === 0
        ? avgGain === 0
          ? 50
          : 100
        : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return rsi;
}

export function computeEMA(candles: Candle[], period: number): number[] {
  const multiplier = 2 / (period + 1);
  const ema: number[] = [];
  candles.forEach((candle, index) => {
    ema.push(
      index === 0
        ? candle.c
        : candle.c * multiplier + ema[index - 1] * (1 - multiplier),
    );
  });
  return ema;
}

export function computeATR(candles: Candle[], period = 14): number[] {
  const atr: number[] = Array(candles.length).fill(0);
  for (let i = 1; i < candles.length; i++) {
    const trueRange = Math.max(
      candles[i].h - candles[i].l,
      Math.abs(candles[i].h - candles[i - 1].c),
      Math.abs(candles[i].l - candles[i - 1].c),
    );
    atr[i] =
      i < period
        ? (atr[i - 1] * (i - 1) + trueRange) / i
        : (atr[i - 1] * (period - 1) + trueRange) / period;
  }
  return atr;
}

export function getSignalDecision(
  candles: Candle[],
  index: number,
  parameters: SignalParameters,
  hasPosition: boolean,
) {
  const rsiPeriod = parameters.rsiPeriod ?? 14;
  const emaFastPeriod = parameters.emaFast ?? 9;
  const emaSlowPeriod = parameters.emaSlow ?? 21;
  if (index < Math.max(rsiPeriod, emaFastPeriod, emaSlowPeriod, 50) || index >= candles.length) return { buy: false, sell: false };
  const rsi = computeRSI(candles, rsiPeriod);
  const emaFast = computeEMA(candles, emaFastPeriod);
  const emaSlow = computeEMA(candles, emaSlowPeriod);
  const emaTrend = computeEMA(candles, 50);
  const base = getSignalDecisionFromIndicators(
    index, parameters, hasPosition, rsi, emaFast, emaSlow, emaTrend,
    candles.map((candle) => candle.c),
  );
  if (!base.buy || hasPosition) return base;
  const current = candles[index];
  const averageVolume = candles.slice(index - 20, index)
    .reduce((sum, candle) => sum + Math.max(0, candle.v), 0) / 20;
  const volumeRatio = averageVolume > 0 ? current.v / averageVolume : 0;
  const momentum3 = candles[index - 3]?.c > 0
    ? (current.c / candles[index - 3].c) - 1
    : 0;
  const atr = computeATR(candles, 14)[index];
  const bodyAtr = atr > 0 ? (current.c - current.o) / atr : -Infinity;
  return {
    buy: volumeRatio >= 0.7 && momentum3 > 0 && bodyAtr >= -0.05,
    sell: base.sell,
  };
}


/**
 * Trend-following entry/exit model: EMA regime, directional movement,
 * ATR-normalized breakout/pullback confirmation and bounded RSI momentum.
 * The caller supplies a completed-candle index for both paper and live modes.
 */
export function getTrendDecision(candles: Candle[], index: number, hasPosition: boolean) {
  if (index < 51 || index >= candles.length) return { buy: false, sell: false };
  const ema20 = computeEMA(candles, 20);
  const ema50 = computeEMA(candles, 50);
  const rsi = computeRSI(candles, 14);
  const atr = computeATR(candles, 14);
  const current = candles[index];
  const previous = candles[index - 1];
  const atrValue = atr[index];
  if (!Number.isFinite(atrValue) || atrValue <= 0) return { buy: false, sell: false };
  let positiveDm = 0;
  let negativeDm = 0;
  for (let i = index - 13; i <= index; i++) {
    const up = candles[i].h - candles[i - 1].h;
    const down = candles[i - 1].l - candles[i].l;
    if (up > down && up > 0) positiveDm += up;
    else if (down > up && down > 0) negativeDm += down;
  }
  const directionalTotal = positiveDm + negativeDm;
  const directionalBias = directionalTotal > 0 ? (positiveDm - negativeDm) / directionalTotal : 0;
  const recentHigh = Math.max(...candles.slice(index - 20, index).map((c) => c.h));
  const breakout = current.c > recentHigh && current.c > current.o;
  const pullbackReclaim = current.l <= ema20[index] + atrValue * 0.2 &&
    current.c > ema20[index] && current.c > previous.c && current.c > current.o;
  const trendUp = ema20[index] > ema50[index] && ema50[index] > ema50[index - 5] &&
    current.c > ema50[index] && directionalBias >= 0.12;
  const buy = !hasPosition && trendUp && (breakout || pullbackReclaim) && rsi[index] >= 48 && rsi[index] <= 70;
  const sell = hasPosition && (ema20[index] < ema50[index] || current.c < ema50[index] - atrValue * 0.5 ||
    (rsi[index] < 42 && current.c < previous.c));
  return { buy, sell };
}

export function getRotationDecision(
  candles: Candle[],
  index: number,
  hasPosition: boolean,
) {
  const decision = getSignalDecision(
    candles,
    index,
    { rsiPeriod: 14, rsiOversold: 42, rsiOverbought: 68, emaFast: 9, emaSlow: 21 },
    hasPosition,
  );
  if (hasPosition || !decision.buy || index < 50 || index >= candles.length) {
    return decision;
  }
  const close = candles[index].c;
  const previousClose = candles[index - 4]?.c ?? 0;
  const momentum = previousClose > 0 ? ((close / previousClose) - 1) * 100 : 0;
  const averageVolume = candles.slice(index - 20, index)
    .reduce((sum, candle) => sum + Math.max(0, candle.v), 0) / 20;
  const volumeRatio = averageVolume > 0 ? candles[index].v / averageVolume : 0;
  const atr = computeATR(candles, 14)[index];
  const ema50 = computeEMA(candles, 50);
  const volatilityPct = close > 0 && atr > 0 ? (atr / close) * 100 : Infinity;
  const riskAdjustedMomentum = volatilityPct > 0 && Number.isFinite(volatilityPct)
    ? momentum / volatilityPct
    : 0;
  return {
    buy: Number.isFinite(momentum) && momentum > Math.max(0.05, volatilityPct * 0.12) &&
      momentum <= 4 && volumeRatio >= 0.8 && riskAdjustedMomentum >= 0.35 &&
      ema50[index] > ema50[index - 5],
    sell: decision.sell,
  };
}

export function getSignalDecisionFromIndicators(
  index: number,
  parameters: SignalParameters,
  hasPosition: boolean,
  rsi: number[],
  emaFast: number[],
  emaSlow: number[],
  emaTrend: number[] = emaSlow,
  closes?: number[],
) {
  if (
    index < 1 || index >= rsi.length || index >= emaFast.length ||
    index >= emaSlow.length || index >= emaTrend.length ||
    index < Math.max(parameters.rsiPeriod ?? 14, parameters.emaFast ?? 9, parameters.emaSlow ?? 21, 50)
  ) return { buy: false, sell: false };
  const oversold = parameters.rsiOversold ?? 35;
  const overbought = parameters.rsiOverbought ?? 68;
  const trendWasRising = emaTrend[index] >= emaTrend[index - 3];
  const priceAboveTrend = !closes || closes[index] >= emaTrend[index];
  const priceBelowTrend = !!closes && closes[index] < emaTrend[index] * 0.995;
  const bullishMomentum =
    rsi[index] > rsi[index - 1] &&
    rsi[index - 1] <= Math.max(62, oversold + 20) &&
    rsi[index] <= 70;
  return {
    buy:
      !hasPosition && emaFast[index] > emaSlow[index] &&
      emaSlow[index] >= emaSlow[index - 3] * 0.999 &&
      trendWasRising && priceAboveTrend && bullishMomentum,
    sell:
      hasPosition &&
      (rsi[index] >= overbought || emaFast[index] < emaSlow[index] || priceBelowTrend),
  };
}

/**
 * Grid cycling. The [lower, upper] range (configured, or the 10th-90th percentile of the last 80
 * closes) is split into `gridCount` equal steps. The bot buys when a candle wicks down to a grid line
 * in the lower half of the range and closes back above it (a bounce off a grid level), and sells one
 * full grid step above its entry (or in the top quarter of the range, or when the range breaks down).
 * It holds ONE lot at a time: this is grid cycling, not a ladder of resting limit orders.
 * When one step is too small to cover round-trip fees it does not trade.
 */
export function getGridDecision(
  candles: Candle[], index: number, gridCount: number, hasPosition: boolean,
  lowerBound?: number, upperBound?: number, entryPrice = 0,
) {
  if (index < 50 || index >= candles.length || !Number.isFinite(gridCount) || gridCount < 2) {
    return { buy: false, sell: false };
  }
  const history = candles.slice(Math.max(0, index - 80), index);
  const configured = lowerBound !== undefined && upperBound !== undefined &&
    Number.isFinite(lowerBound) && Number.isFinite(upperBound) && lowerBound < upperBound;
  const quantile = (values: number[], q: number) => {
    const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))] : Number.NaN;
  };
  const lower = configured ? lowerBound! : quantile(history.map((c) => c.c), 0.1);
  const upper = configured ? upperBound! : quantile(history.map((c) => c.c), 0.9);
  const range = upper - lower;
  if (!Number.isFinite(range) || range <= 0) return { buy: false, sell: false };
  const current = candles[index], previous = candles[index - 1];
  const rsi = computeRSI(candles, 14), ema50 = computeEMA(candles, 50);
  const atr = computeATR(candles, 14)[index];
  if (!Number.isFinite(atr) || atr <= 0) return { buy: false, sell: false };

  const step = range / gridCount;
  const position = (current.c - lower) / range;
  const trendDrift = Math.abs(ema50[index] - ema50[index - 10]) / atr;
  const rangeRegime = trendDrift <= 2.25 && current.c >= lower && current.c <= upper;
  // round trip costs 2 taker fees: a step must clear them with margin to be worth trading
  const stepCoversFees = step / current.c >= 3 * BOT_TAKER_FEE_RATE;

  // grid line at or just below the close, and whether this candle bounced off it
  const level = lower + Math.floor((current.c - lower) / step) * step;
  const bouncedOffLevel = current.l <= level + atr * 0.1 && current.c > level;
  const levelPosition = (level - lower) / range;
  const reclaim = current.c > current.o && current.c >= previous.c && rsi[index] > rsi[index - 1];

  const buy = !hasPosition && rangeRegime && stepCoversFees && bouncedOffLevel &&
    levelPosition <= 0.5 && reclaim && rsi[index] <= 56;

  const reachedNextGrid = entryPrice > 0 && current.c >= entryPrice + step;
  const upperZone = position >= 0.75;
  const rangeBroken = current.c < lower - atr;
  const momentumExit = rsi[index] >= 60 && current.c > previous.c && (entryPrice <= 0 || current.c > entryPrice);
  const sell = hasPosition && (reachedNextGrid || upperZone || rangeBroken || momentumExit);
  return { buy, sell };
}

export function getDcaDecision(
  candles: Candle[], index: number, intervalElapsed: boolean, hasPosition: boolean, entryPrice = 0,
) {
  if (index < 50 || index >= candles.length) return { buy: false, sell: false };
  const rsi = computeRSI(candles, 14), ema20 = computeEMA(candles, 20), ema50 = computeEMA(candles, 50);
  const atr = computeATR(candles, 14)[index];
  const current = candles[index], previous = candles[index - 1];
  if (!Number.isFinite(atr) || atr <= 0) return { buy: false, sell: false };
  const trendConfirmed = ema20[index] > ema50[index] && ema50[index] >= ema50[index - 4] * 0.997;
  const pullback = current.l <= ema20[index] + atr * 0.15 && current.c >= ema50[index] - atr * 0.65 &&
    current.c <= ema20[index] + atr * 0.35;
  const reclaim = current.c > current.o && current.c >= previous.c && rsi[index] >= 38 && rsi[index] <= 62;
  const notAveragingUp = !hasPosition || (entryPrice > 0 && current.c <= entryPrice - atr * 0.35);
  const buy = intervalElapsed && trendConfirmed && pullback && reclaim && notAveragingUp;
  const adaptiveTarget = entryPrice > 0 ? Math.max(entryPrice * 0.015, atr * 1.5) : 0;
  const sell = hasPosition && entryPrice > 0 && (current.c >= entryPrice + adaptiveTarget || rsi[index] >= 70 ||
    ema20[index] < ema50[index] || current.c < ema50[index] - atr);
  return { buy, sell };
}

export function getDcaIntervalMs(interval: unknown) {
  const intervals: Record<string, number> = {
    "15m": 15 * 60 * 1000,
    "30m": 30 * 60 * 1000,
    "1h": 60 * 60 * 1000,
    "4h": 4 * 60 * 60 * 1000,
    "8h": 8 * 60 * 60 * 1000,
    "12h": 12 * 60 * 60 * 1000,
    "1d": 24 * 60 * 60 * 1000,
    "3d": 3 * 24 * 60 * 60 * 1000,
    "1w": 7 * 24 * 60 * 60 * 1000,
  };
  return intervals[String(interval)] ?? 60 * 60 * 1000;
}
