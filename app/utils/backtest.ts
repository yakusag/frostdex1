// Backtests use the Bot-page decision helpers and the shared Capital Rotation model.
import {
  Kalman1D,
  adaptiveConformalDecision,
  analyzeMarket,
  featuresAt,
  fuseMultiTimeframe,
  normalizeParams as normalizeRotationParams,
  predictPUp,
  scoreCandidate,
  sigma1m,
  smoothedP,
  trainEnsemble,
} from "../../shared/rotation/engine";
import {
  newHorizonCalibrationBucket,
  queueHorizonForecast,
  resolveHorizonForecasts,
} from "../../shared/rotation/horizon-calibration";
import type { Candle, Signal } from "../components/BotChart";
import {
  BOT_TAKER_FEE_RATE,
  BOT_MAINTENANCE_MARGIN_RATE,
  computeATR,
  getDcaDecision,
  getDcaIntervalMs,
  getGridDecision,
  getLongLiquidationPrice,
  getRotationDecision,
  getSignalDecision,
  getSniperAlert,
  getTrendDecision,
  normalizeSimulationLeverage,
} from "./bot-strategy";
import { normalizeTrendParameter } from "./trend-strategy";

export type Strategy =
  | "grid"
  | "dca"
  | "signal"
  | "trend"
  | "sniper"
  | "rotation"
  | "capitalRotation";
export type Timeframe = "1m" | "15m" | "1h" | "4h" | "1d";

export interface BacktestResult {
  totalReturn: number;
  totalReturnPct: number;
  totalTrades: number;
  winRate: number;
  maxDrawdown: number;
  sharpe: number;
  feesPaid: number;
  slippagePaid: number;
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
      slippagePaid: 0,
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
  let slippagePaid = 0;
  let liquidations = 0;
  let entryPrice = 0;
  let positionSide: 1 | -1 = 1;
  let stopPrice = 0;
  let targetPrice = 0;
  let rotationStopDistance = 0;
  let rotationTargetDistance = 0;
  let rotationEntryIndex = -1;
  let lastDcaBuyTime =
    (candles[20]?.t ?? 0) - (params.intervalMs || getDcaIntervalMs("1h"));
  let peak = investment;
  let maxDD = 0;
  let currentUtcDay = Math.floor((candles[20]?.t ?? 0) / 86_400_000);
  let dayStartEquity = investment;
  let dailyLossHalted = false;

  const atr = computeATR(candles, 14);
  const trendStopAtr = normalizeTrendParameter(params.stopAtr, 2);
  const trendRewardRisk = normalizeTrendParameter(params.rewardRisk, 2.5);
  const rotationParams = normalizeRotationParams({
    ...params,
    leverage: selectedLeverage,
  });
  const rotationSlippage =
    strategy === "capitalRotation" ? rotationParams.slippage : 0;
  const rotationFeeRate =
    strategy === "capitalRotation"
      ? rotationParams.feeRate
      : BOT_TAKER_FEE_RATE;
  const rotationCandles =
    strategy === "capitalRotation"
      ? candles.map(({ t, o, h, l, c, v }) => ({ t, o, h, l, c, v }))
      : [];
  let rotationModel: ReturnType<typeof trainEnsemble> = null;
  let lastRotationTrainIndex = -30;
  const rotationKalman = new Kalman1D();
  const rotationCalibration = newHorizonCalibrationBucket();

  const openPosition = (
    marginBudget: number,
    price: number,
    side: 1 | -1 = 1,
  ) => {
    const margin = Math.min(marginBudget, cash);
    if (!Number.isFinite(margin) || margin <= 0 || price <= 0) return false;
    const quantity = (margin * selectedLeverage) / price;
    const notional = quantity * price;
    const fee = notional * rotationFeeRate;
    if (margin + fee > cash) return false;

    entryPrice =
      position > 0
        ? (entryPrice * position + price * quantity) / (position + quantity)
        : price;
    position += quantity;
    positionSide = side;
    reservedMargin += margin;
    cash -= margin + fee;
    positionFees += fee;
    feesPaid += fee;
    return true;
  };

  for (let i = 20; i < candles.length; i++) {
    const c = candles[i];
    const portfolioValue =
      cash + reservedMargin + position * (c.c - entryPrice) * positionSide;
    const utcDay = Math.floor(c.t / 86_400_000);
    if (utcDay !== currentUtcDay) {
      currentUtcDay = utcDay;
      dayStartEquity = portfolioValue;
      dailyLossHalted = false;
    }
    equity.push(portfolioValue);
    if (portfolioValue > peak) peak = portfolioValue;
    const dd = (peak - portfolioValue) / peak;
    if (dd > maxDD) maxDD = dd;

    let shouldBuy = false;
    let shouldSell = false;
    let exitPrice = c.c;
    let wasLiquidated = false;
    let rotationCandidate: ReturnType<typeof scoreCandidate> | null = null;
    if (strategy === "capitalRotation") {
      const history = rotationCandles.slice(0, i);
      if (
        history.length >= 270 &&
        (!rotationModel || i - lastRotationTrainIndex >= 30)
      ) {
        const trained = trainEnsemble(
          history.slice(-720),
          rotationParams.trees,
          rotationParams.eta,
          history[history.length - 1].t,
        );
        if (trained) {
          rotationModel = trained;
          lastRotationTrainIndex = i;
        }
      }

      resolveHorizonForecasts(rotationCalibration, history, c.t, 60_000);
      if (rotationModel && history.length > 0) {
        const x = featuresAt(history, history.length - 1);
        const analysis = analyzeMarket(history);
        if (x && analysis) {
          const rawProbability = predictPUp(rotationModel, x);
          const pUp = smoothedP(
            rotationKalman,
            fuseMultiTimeframe(rawProbability, analysis),
          );
          const conformal = adaptiveConformalDecision(
            rotationCalibration.adaptive,
            pUp,
            rotationModel.conformalQ ?? 1,
          );
          queueHorizonForecast(
            rotationCalibration,
            10,
            {
              candleTime: history[history.length - 1].t,
              close: history[history.length - 1].c,
              pUp,
            },
            60_000,
            conformal.threshold,
          );
          const baseMargin = Math.min(
            cash / (1 + rotationParams.feeRate),
            (cash + reservedMargin) / rotationParams.maxPositions,
          );
          const candidate = scoreCandidate(
            {
              symbol: "BACKTEST",
              price: c.o,
              pUp,
              sigma: sigma1m(history),
              analysis,
              distZ: x[0],
              conformalEligible: conformal.eligible,
              conformalSetSize: conformal.setSize,
              conformalIncludeUp: conformal.includeUp,
              conformalIncludeDown: conformal.includeDown,
            },
            baseMargin,
            rotationParams,
          );
          if (
            candidate.conformalEligible &&
            candidate.score > rotationParams.minScore
          ) {
            rotationCandidate = candidate;
          }
        }
      }
    }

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
    } else if (strategy === "trend" || strategy === "rotation") {
      const decision =
        strategy === "trend"
          ? getTrendDecision(candles, i, position > 0)
          : getRotationDecision(candles, i, position > 0);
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
    } else if (strategy === "capitalRotation") {
      if (position > 0) {
        const stop = entryPrice * (1 - positionSide * rotationStopDistance);
        const target = entryPrice * (1 + positionSide * rotationTargetDistance);
        const stopHit = positionSide === 1 ? c.l <= stop : c.h >= stop;
        const targetHit = positionSide === 1 ? c.h >= target : c.l <= target;
        const timeframeMinutes = {
          "1m": 1,
          "15m": 15,
          "1h": 60,
          "4h": 240,
          "1d": 1440,
        }[timeframe];
        const timeStopBars = Math.max(
          1,
          Math.ceil(rotationParams.timeStopMin / timeframeMinutes),
        );
        if (stopHit) {
          shouldSell = true;
          exitPrice = stop;
        } else if (targetHit) {
          shouldSell = true;
          exitPrice = target;
        } else if (i - rotationEntryIndex >= timeStopBars) {
          shouldSell = true;
          exitPrice = c.c;
        }
      } else {
        shouldBuy = rotationCandidate !== null;
      }
    }

    if (strategy === "capitalRotation") {
      if (
        portfolioValue <=
        dayStartEquity * (1 - rotationParams.dailyLossPct / 100)
      ) {
        dailyLossHalted = true;
        if (position > 0) {
          shouldSell = true;
          shouldBuy = false;
          exitPrice = c.c;
        }
      }
      if (dailyLossHalted) shouldBuy = false;
    }

    if (position > 0 && selectedLeverage > 1) {
      const liquidationPrice =
        positionSide === 1
          ? getLongLiquidationPrice(entryPrice, selectedLeverage)
          : (entryPrice * (1 + 1 / selectedLeverage)) /
            (1 + BOT_MAINTENANCE_MARGIN_RATE);
      const liquidationHit =
        positionSide === 1 ? c.l <= liquidationPrice : c.h >= liquidationPrice;
      if (liquidationHit) {
        shouldSell = true;
        shouldBuy = false;
        exitPrice = liquidationPrice;
        wasLiquidated = true;
      }
    }

    if (shouldBuy && cash > 0) {
      if (strategy === "capitalRotation" && rotationCandidate) {
        const side = rotationCandidate.side === "LONG" ? 1 : -1;
        const equityNow =
          cash + reservedMargin + position * (c.o - entryPrice) * positionSide;
        const rewardRisk = rotationCandidate.tpDist / rotationCandidate.slDist;
        const fullKelly = Math.max(
          0,
          rotationCandidate.pTP - (1 - rotationCandidate.pTP) / rewardRisk,
        );
        const riskFraction = Math.min(0.005, fullKelly * 0.25);
        const margin = Math.min(
          rotationCandidate.margin,
          (equityNow * riskFraction) /
            (selectedLeverage * rotationCandidate.slDist),
        );
        const fillPrice = c.o * (1 + side * rotationSlippage);
        if (openPosition(margin, fillPrice, side)) {
          slippagePaid += position * Math.abs(fillPrice - c.o);
          rotationStopDistance = rotationCandidate.slDist;
          rotationTargetDistance = rotationCandidate.tpDist;
          rotationEntryIndex = i;
          signals.push({
            t: c.t,
            price: fillPrice,
            side: side === 1 ? "BUY" : "SELL",
          });
        }
      } else if (strategy === "trend" || strategy === "rotation") {
        const stopDistance = atr[i] * trendStopAtr;
        const quantity =
          Number.isFinite(stopDistance) && stopDistance > 0
            ? Math.min(
                (investment * (strategy === "rotation" ? 0.005 : 0.01)) /
                  stopDistance,
                (investment *
                  (strategy === "rotation" ? 0.15 : 0.25) *
                  selectedLeverage) /
                  c.c,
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
      const closedSide = positionSide;
      const fillExitPrice =
        strategy === "capitalRotation"
          ? exitPrice * (1 - closedSide * rotationSlippage)
          : exitPrice;
      const directionalPnl =
        position * (fillExitPrice - entryPrice) * closedSide;
      const notional = position * fillExitPrice;
      const exitFee = notional * rotationFeeRate;
      const liquidationFee = wasLiquidated
        ? notional * BOT_MAINTENANCE_MARGIN_RATE
        : 0;
      const tradePnl = directionalPnl - positionFees - exitFee - liquidationFee;
      cash += Math.max(
        0,
        reservedMargin + directionalPnl - exitFee - liquidationFee,
      );
      if (strategy === "capitalRotation") {
        slippagePaid += position * Math.abs(fillExitPrice - exitPrice);
      }
      feesPaid += exitFee + liquidationFee;
      trades++;
      if (tradePnl > 0) wins++;
      if (wasLiquidated) liquidations++;
      position = 0;
      positionSide = 1;
      reservedMargin = 0;
      positionFees = 0;
      rotationStopDistance = 0;
      rotationTargetDistance = 0;
      rotationEntryIndex = -1;
      signals.push({
        t: c.t,
        price: fillExitPrice,
        side: closedSide === 1 ? "SELL" : "BUY",
      });
    }
  }

  const finalPrice = candles[candles.length - 1].c;
  const estimatedCloseFee =
    position > 0 ? position * finalPrice * rotationFeeRate : 0;
  const finalFillPrice =
    strategy === "capitalRotation"
      ? finalPrice * (1 - positionSide * rotationSlippage)
      : finalPrice;
  const estimatedCloseSlippage =
    strategy === "capitalRotation" && position > 0
      ? position * Math.abs(finalFillPrice - finalPrice)
      : 0;
  feesPaid += estimatedCloseFee;
  slippagePaid += estimatedCloseSlippage;
  const finalValue =
    cash +
    reservedMargin +
    position * (finalFillPrice - entryPrice) * positionSide -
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
    "1m": 525_600,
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
    slippagePaid,
    liquidations,
    leverage: selectedLeverage,
    signals,
    equityCurve: equity,
  };
}
