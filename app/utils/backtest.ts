// Pure backtest engine. It deliberately calls the SAME decision functions as the live bots
// (app/utils/bot-strategy.ts) so backtest results describe what the bots actually do.
import type { Candle, Signal } from "../components/BotChart";
import {
  BOT_TAKER_FEE_RATE,
  BOT_MAINTENANCE_MARGIN_RATE,
  computeATR,
  getDcaDecision,
  getDcaIntervalMs,
  getGridDecision,
  getLongLiquidationPrice,
  getSignalDecision,
  getSniperAlert,
  getTrendDecision,
  normalizeSimulationLeverage,
} from "./bot-strategy";
import { normalizeTrendParameter } from "./trend-strategy";

export type Strategy = "grid" | "dca" | "signal" | "trend" | "sniper";
export type Timeframe = "15m" | "1h" | "4h" | "1d";

export interface BacktestResult {
  totalReturn: number;
  totalReturnPct: number;
  totalTrades: number;
  winRate: number;
  maxDrawdown: number;
  sharpe: number;
  feesPaid: number;
  liquidations: number;
  leverage: number;
  signals: Signal[];
  equityCurve: number[];
}

export function runBacktest(
  candles: Candle[],
  strategy: Strategy,
  params: Record<string, number>,
  investment: number,
  leverage = 1,
  timeframe: Timeframe = "1h",
): BacktestResult {
  const selectedLeverage = normalizeSimulationLeverage(leverage);
  if (!Number.isFinite(investment) || investment <= 0 || candles.length === 0) {
    return {
      totalReturn: 0,
      totalReturnPct: 0,
      totalTrades: 0,
      winRate: 0,
      maxDrawdown: 0,
      sharpe: 0,
      feesPaid: 0,
      liquidations: 0,
      leverage: selectedLeverage,
      signals: [],
      equityCurve: [Math.max(0, investment || 0)],
    };
  }

  const signals: Signal[] = [];
  const equity: number[] = [investment];
  let cash = investment;
  let position = 0;
  let reservedMargin = 0;
  let positionFees = 0;
  let trades = 0;
  let wins = 0;
  let feesPaid = 0;
  let liquidations = 0;
  let entryPrice = 0;
  let stopPrice = 0;
  let targetPrice = 0;
  let lastDcaBuyTime =
    (candles[20]?.t ?? 0) - (params.intervalMs || getDcaIntervalMs("1h"));
  let peak = investment;
  let maxDD = 0;

  const atr = computeATR(candles, 14);
  const trendStopAtr = normalizeTrendParameter(params.stopAtr, 2);
  const trendRewardRisk = normalizeTrendParameter(params.rewardRisk, 2.5);

  const openPosition = (marginBudget: number, price: number) => {
    const margin = Math.min(marginBudget, cash);
    if (!Number.isFinite(margin) || margin <= 0 || price <= 0) return false;
    const quantity = (margin * selectedLeverage) / price;
    const notional = quantity * price;
    const fee = notional * BOT_TAKER_FEE_RATE;
    if (margin + fee > cash) return false;

    entryPrice =
      position > 0
        ? (entryPrice * position + price * quantity) / (position + quantity)
        : price;
    position += quantity;
    reservedMargin += margin;
    cash -= margin + fee;
    positionFees += fee;
    feesPaid += fee;
    return true;
  };

  for (let i = 20; i < candles.length; i++) {
    const c = candles[i];
    const portfolioValue =
      cash + reservedMargin + position * (c.c - entryPrice);
    equity.push(portfolioValue);
    if (portfolioValue > peak) peak = portfolioValue;
    const dd = (peak - portfolioValue) / peak;
    if (dd > maxDD) maxDD = dd;

    let shouldBuy = false;
    let shouldSell = false;
    let exitPrice = c.c;
    let wasLiquidated = false;

    if (strategy === "signal") {
      // Same decision function as the live signal bot (EMA50 trend filter, volume/momentum confirmation).
      const decision = getSignalDecision(
        candles,
        i,
        {
          rsiPeriod: params.rsiPeriod || 14,
          rsiOversold: params.rsiOversold || 35,
          rsiOverbought: params.rsiOverbought || 68,
          emaFast: params.emaFast || 9,
          emaSlow: params.emaSlow || 21,
        },
        position > 0,
      );
      shouldBuy = decision.buy;
      shouldSell = decision.sell;
    } else if (strategy === "grid") {
      const decision = getGridDecision(
        candles,
        i,
        params.grids || 10,
        position > 0,
        params.lower,
        params.upper,
        position > 0 ? entryPrice : 0,
      );
      shouldBuy = decision.buy;
      shouldSell = decision.sell;
    } else if (strategy === "dca") {
      // Same decision function as the live DCA bot (trend + pullback + reclaim, no averaging up).
      const decision = getDcaDecision(
        candles,
        i,
        c.t - lastDcaBuyTime >= (params.intervalMs || getDcaIntervalMs("1h")),
        position > 0,
        position > 0 ? entryPrice : 0,
      );
      shouldBuy = decision.buy && cash > 0;
      shouldSell = decision.sell;
    } else if (strategy === "trend") {
      // Same decision function as the live trend bot (EMA regime, directional bias, breakout/pullback).
      const decision = getTrendDecision(candles, i, position > 0);
      if (position > 0 && c.l <= stopPrice) {
        shouldSell = true;
        exitPrice = stopPrice;
      } else if (position > 0 && c.h >= targetPrice) {
        shouldSell = true;
        exitPrice = targetPrice;
      } else {
        shouldBuy = decision.buy;
        shouldSell = decision.sell;
      }
    } else if (strategy === "sniper") {
      const alert = getSniperAlert("BACKTEST", candles, i);
      shouldBuy = position === 0 && alert?.kind === "PUMP";
      shouldSell = position > 0 && alert?.kind === "DUMP";
    }

    if (position > 0 && selectedLeverage > 1) {
      const liquidationPrice = getLongLiquidationPrice(
        entryPrice,
        selectedLeverage,
      );
      if (c.l <= liquidationPrice) {
        shouldSell = true;
        shouldBuy = false;
        exitPrice = liquidationPrice;
        wasLiquidated = true;
      }
    }

    if (shouldBuy && cash > 0) {
      if (strategy === "trend") {
        const stopDistance = atr[i] * trendStopAtr;
        const quantity =
          Number.isFinite(stopDistance) && stopDistance > 0
            ? Math.min(
                (investment * 0.01) / stopDistance,
                (investment * 0.25 * selectedLeverage) / c.c,
              )
            : 0;
        if (quantity > 0) {
          const margin = (quantity * c.c) / selectedLeverage;
          if (openPosition(margin, c.c)) {
            stopPrice = c.c - stopDistance;
            targetPrice = c.c + stopDistance * trendRewardRisk;
            signals.push({ t: c.t, price: c.c, side: "BUY" });
          }
        }
      } else {
        const margin =
          strategy === "dca"
            ? Math.min(
                cash / (1 + BOT_TAKER_FEE_RATE),
                params.amountPerBuy || investment * 0.1,
              )
            : strategy === "sniper"
              ? Math.min(cash * 0.25, investment * 0.25)
              : Math.min(cash * 0.95, params.amountPerBuy || cash * 0.5);
        if (openPosition(margin, c.c)) {
          if (strategy === "dca") lastDcaBuyTime = c.t;
          signals.push({ t: c.t, price: c.c, side: "BUY" });
        }
      }
    } else if (shouldSell && position > 0) {
      const grossPnl = position * (exitPrice - entryPrice);
      const notional = position * exitPrice;
      const exitFee = notional * BOT_TAKER_FEE_RATE;
      const liquidationFee = wasLiquidated
        ? notional * BOT_MAINTENANCE_MARGIN_RATE
        : 0;
      const tradePnl = grossPnl - positionFees - exitFee - liquidationFee;
      cash += Math.max(0, reservedMargin + grossPnl - exitFee - liquidationFee);
      feesPaid += exitFee + liquidationFee;
      trades++;
      if (tradePnl > 0) wins++;
      if (wasLiquidated) liquidations++;
      position = 0;
      reservedMargin = 0;
      positionFees = 0;
      signals.push({ t: c.t, price: exitPrice, side: "SELL" });
    }
  }

  const finalPrice = candles[candles.length - 1].c;
  const estimatedCloseFee =
    position > 0 ? position * finalPrice * BOT_TAKER_FEE_RATE : 0;
  feesPaid += estimatedCloseFee;
  const finalValue =
    cash +
    reservedMargin +
    position * (finalPrice - entryPrice) -
    estimatedCloseFee;
  equity.push(finalValue);
  if (finalValue > peak) peak = finalValue;
  maxDD = Math.max(maxDD, peak > 0 ? (peak - finalValue) / peak : 0);
  const totalReturn = finalValue - investment;
  const totalReturnPct = (totalReturn / investment) * 100;
  const winRate = trades > 0 ? (wins / trades) * 100 : 0;

  const returns = equity
    .slice(1)
    .map((value, i) => (equity[i] > 0 ? (value - equity[i]) / equity[i] : 0));
  const meanR = returns.reduce((a, b) => a + b, 0) / returns.length;
  const stdR = Math.sqrt(
    returns.reduce((a, r) => a + (r - meanR) ** 2, 0) / returns.length,
  );
  const periodsPerYear: Record<Timeframe, number> = {
    "15m": 35_040,
    "1h": 8_760,
    "4h": 2_190,
    "1d": 365,
  };
  const sharpe =
    stdR > 0 && returns.length > 0
      ? (meanR / stdR) * Math.sqrt(periodsPerYear[timeframe])
      : 0;

  return {
    totalReturn,
    totalReturnPct,
    totalTrades: trades,
    winRate,
    maxDrawdown: maxDD * 100,
    sharpe,
    feesPaid,
    liquidations,
    leverage: selectedLeverage,
    signals,
    equityCurve: equity,
  };
}
