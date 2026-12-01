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
