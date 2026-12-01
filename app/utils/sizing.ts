// Position sizing that works from the exchange minimum order up to any allocation.
import { BOT_TAKER_FEE_RATE, normalizeSimulationLeverage } from "./bot-strategy";

export const MAX_AUTO_LEVERAGE = 5;
const MIN_ORDER_BUFFER = 1.01; // survives step rounding and tiny price moves
export const MAX_RISK_WHEN_BUMPED = 0.02; // never risk more than 2% of the allocation to reach the minimum order

/**
 * Smallest leverage at which the minimum order is affordable. At 1x the margin of a minimum order is
 * its full notional plus fees, so a 10 USDT allocation cannot place a 10 USDT order without >1x.
 */
export function getLeverageFloorForAllocation(allocation: number, minNotional: number) {
  const needed = minNotional * MIN_ORDER_BUFFER;
  if (!(allocation > 0) || !(needed > 0)) return 1;
  const room = allocation / needed - BOT_TAKER_FEE_RATE; // upper bound for 1/L
  if (room <= 0) return MAX_AUTO_LEVERAGE;
  return Math.min(MAX_AUTO_LEVERAGE, Math.max(1, Math.ceil(1 / room - 1e-9)));
}

export function getEffectiveLeverage(userLeverage: unknown, allocation: number, minNotional = 10) {
  return Math.max(normalizeSimulationLeverage(userLeverage), getLeverageFloorForAllocation(allocation, minNotional));
}

export function getDcaExecutionMarginBudget(p: {
  buyMarginBudget: number;
  strategyBudget: number;
  minimumOrderNotional: number;
  price: number;
  marginPerNotional: number;
  quantityStep: number;
}) {
  const roundingBuffer =
    p.minimumOrderNotional * BOT_TAKER_FEE_RATE +
    p.quantityStep * p.price * p.marginPerNotional;
  return Math.min(p.strategyBudget, p.buyMarginBudget + roundingBuffer);
}

export function getOrderQuantityForNotional(
  targetNotional: number,
  price: number,
  rules: {
    base_dp: number;
    base_tick: number;
    base_min: number;
    min_notional: number;
  },
) {
  if (
    !Number.isFinite(targetNotional) ||
    targetNotional <= 0 ||
    !Number.isFinite(price) ||
    price <= 0 ||
    !Number.isInteger(rules.base_dp) ||
    rules.base_dp < 0 ||
    !Number.isFinite(rules.base_tick) ||
    rules.base_tick < 0 ||
    !Number.isFinite(rules.base_min) ||
    rules.base_min < 0 ||
    !Number.isFinite(rules.min_notional) ||
    rules.min_notional < 0
  ) {
    return null;
  }

  const step = rules.base_tick || 10 ** -rules.base_dp;
  if (!Number.isFinite(step) || step <= 0) return null;
  const minimumQuantity = Math.max(
    rules.base_min,
    rules.min_notional / price,
  );
  const desiredQuantity = targetNotional / price;
  const quantity =
    desiredQuantity >= minimumQuantity
      ? Math.floor(desiredQuantity / step + 1e-10) * step
      : Math.ceil(minimumQuantity / step - 1e-10) * step;
  const normalized = Number(quantity.toFixed(rules.base_dp));

  if (
    !Number.isFinite(normalized) ||
    normalized <= 0 ||
    normalized + step * 1e-9 < minimumQuantity
  ) {
    const roundedMinimum = Number(
      (Math.ceil(minimumQuantity / step - 1e-10) * step).toFixed(
        rules.base_dp,
      ),
    );
    return Number.isFinite(roundedMinimum) && roundedMinimum > 0
      ? roundedMinimum
      : null;
  }
  return normalized;
}

export type SizeSkip = "no_stop" | "unaffordable" | "risk_too_high";
export interface SizedEntry {
  notional: number; // 0 when skipped
  bumped: boolean; // raised to the exchange minimum
  skip: SizeSkip | null;
}

/**
 * Fixed-fractional risk sizing:
 *   notional = min( budget*riskFraction / stopFrac ,  min(available, budget)*marginShare / marginPerNotional )
 * Both terms scale linearly with the allocation, so there is no upper limit. When the result falls
 * below the exchange minimum it is raised to the minimum only if that is affordable and its risk
 * (notional x stopFrac) stays within MAX_RISK_WHEN_BUMPED of the allocation; otherwise it is skipped.
 */
export function computeRiskSizedNotional(p: {
  budget: number;
  available: number;
  riskFraction: number;
  marginShare: number;
  stopFrac: number;
  leverage: number;
  minNotional: number;
  maxNotional?: number;
}): SizedEntry {
  const { budget, available, riskFraction, marginShare, stopFrac, leverage, minNotional } = p;
  if (!(stopFrac > 0) || !(budget > 0)) return { notional: 0, bumped: false, skip: "no_stop" };
  const marginPerNotional = 1 / leverage + BOT_TAKER_FEE_RATE;
  const riskNotional = (budget * riskFraction) / stopFrac;
  const shareNotional = (Math.min(available, budget) * marginShare) / marginPerNotional;
  let notional = Math.min(riskNotional, shareNotional);
  let bumped = false;
  if (notional < minNotional) {
    const target = minNotional * MIN_ORDER_BUFFER;
    if (target * marginPerNotional > Math.min(available, budget)) return { notional: 0, bumped: false, skip: "unaffordable" };
    if (target * stopFrac > budget * MAX_RISK_WHEN_BUMPED) return { notional: 0, bumped: false, skip: "risk_too_high" };
    notional = target;
    bumped = true;
  }
  if (p.maxNotional && p.maxNotional > 0) notional = Math.min(notional, p.maxNotional);
  return { notional, bumped, skip: null };
}
