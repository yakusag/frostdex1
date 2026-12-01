import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_COST_SHARE_OF_RISK, aggregateCandles, breakEvenWinRate, costAwareStopDistance,
  evaluateFrames, resolveFrame, roundTripCostFraction,
} from "../app/utils/frames.ts";
import { MAX_AUTO_LEVERAGE, computeRiskSizedNotional, getDcaExecutionMarginBudget, getEffectiveLeverage, getLeverageFloorForAllocation, getOrderQuantityForNotional } from "../app/utils/sizing.ts";
import { getLastClosedTrendCandleIndex, inferIntervalMs } from "../app/utils/trend-strategy.ts";
import { BOT_TAKER_FEE_RATE } from "../app/utils/bot-strategy.ts";

type C = { t: number; o: number; h: number; l: number; c: number; v: number };
const FIVE = 5 * 60_000;
function walk5m(n: number, sigma: number, seed = 3, start = 1_700_000_000_000): C[] {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const t0 = Math.floor(start / (3600_000)) * 3600_000; // hour aligned
  let p = 100; const out: C[] = [];
  for (let i = 0; i < n; i++) {
    const z = (rnd() + rnd() + rnd() + rnd() - 2) * 1.7, o = p;
    p *= Math.exp(sigma * z);
    out.push({ t: t0 + i * FIVE, o, c: p, h: Math.max(o, p) * (1 + rnd() * sigma * 0.5), l: Math.min(o, p) * (1 - rnd() * sigma * 0.5), v: 100 });
  }
  return out;
}

// ------------------------------------------------------------ frames
test("aggregateCandles builds correct OHLCV for 15m from 5m", () => {
  const base = walk5m(24, 0.002);
  const agg = aggregateCandles(base as never, 15);
  assert.equal(agg.length, 8);
  for (let k = 0; k < 8; k++) {
    const g = base.slice(k * 3, k * 3 + 3);
    assert.equal(agg[k].t, g[0].t);
    assert.equal(agg[k].o, g[0].o);
    assert.equal(agg[k].c, g[2].c);
    assert.equal(agg[k].h, Math.max(...g.map((x) => x.h)));
    assert.equal(agg[k].l, Math.min(...g.map((x) => x.l)));
    assert.equal(agg[k].v, 300);
  }
});

test("aggregateCandles drops an incomplete leading bucket", () => {
  const base = walk5m(24, 0.002).slice(1); // starts 5 min into the first 15m bucket
  const agg = aggregateCandles(base as never, 15);
  assert.equal(agg[0].t, base[2].t); // first complete bucket
  assert.equal(agg.length, 7);
});

test("inferIntervalMs uses the smallest gap so missing candles do not fool it", () => {
  const c = walk5m(30, 0.002);
  c.splice(20, 2); // a gap of 3 intervals
  assert.equal(inferIntervalMs(c as never), FIVE);
});

test("closed-candle detection follows the real frame, not a hardcoded 15m", () => {
  const base = walk5m(400, 0.002);
  const h = aggregateCandles(base as never, 60);
  const last = h[h.length - 1].t;
  assert.equal(getLastClosedTrendCandleIndex(h as never, last + 30 * 60_000), h.length - 2); // hour still open
  assert.equal(getLastClosedTrendCandleIndex(h as never, last + 60 * 60_000), h.length - 1); // hour closed
});

test("auto frame: volatile market picks a shorter frame than a quiet one, and meets the cost budget", () => {
  const now = 1_700_000_000_000 + 2000 * FIVE;
  const quiet = resolveFrame(walk5m(1000, 0.0006) as never, "auto", 2, now);
  const wild = resolveFrame(walk5m(1000, 0.004) as never, "auto", 2, now);
  assert.ok(wild.frameMinutes < quiet.frameMinutes, `wild ${wild.frameMinutes}m, quiet ${quiet.frameMinutes}m`);
  assert.ok(wild.evaluation!.costShare <= MAX_COST_SHARE_OF_RISK);
  // the chosen frame is the SHORTEST one satisfying the budget
  const ev = evaluateFrames(walk5m(1000, 0.004) as never, 2, now);
  const first = ev.find((e) => e.usable && e.costShare <= MAX_COST_SHARE_OF_RISK)!;
  assert.equal(wild.frameMinutes, first.frameMinutes);
});

test("auto frame falls back to the longest frame when no frame pays for itself", () => {
  const now = 1_700_000_000_000 + 2000 * FIVE;
  const dead = resolveFrame(walk5m(1000, 0.0001) as never, "auto", 2, now);
  assert.equal(dead.frameMinutes, 60);
});

test("manual frame preference is honoured when it has enough data", () => {
  const now = 1_700_000_000_000 + 2000 * FIVE;
  assert.equal(resolveFrame(walk5m(1000, 0.004) as never, 15, 2, now).frameMinutes, 15);
  assert.equal(resolveFrame(walk5m(1000, 0.004) as never, 5, 2, now).frameMinutes, 5);
});

test("break-even win rate grows with the cost share", () => {
  assert.ok(Math.abs(breakEvenWinRate(2.5, 0) - 1 / 3.5) < 1e-12);
  assert.ok(Math.abs(breakEvenWinRate(2.5, 0.2) - 1.2 / 3.5) < 1e-12);
  assert.ok(breakEvenWinRate(2.5, 0.5) > breakEvenWinRate(2.5, 0.2));
});

test("cost-aware stop never lets costs exceed the budget share of R", () => {
  const price = 100, tinyAtr = 0.01; // 2*ATR = 0.02% of price: far too tight
  const stop = costAwareStopDistance(price, tinyAtr, 2);
  assert.ok(roundTripCostFraction() * price / stop <= MAX_COST_SHARE_OF_RISK + 1e-12);
  assert.equal(costAwareStopDistance(price, 1, 2), 2); // normal ATR stop untouched
});

// ----------------------------------------------------------- sizing
const base = { riskFraction: 0.01, marginShare: 0.25, stopFrac: 0.005, minNotional: 10 };

test("leverage floor: a 10 USDT allocation cannot place a 10 USDT order at 1x, 2x fixes it", () => {
  assert.equal(getLeverageFloorForAllocation(10, 10), 2);
  assert.equal(getLeverageFloorForAllocation(11, 10), 1); // margin 10.1*(1+fee) = 10.105 ... see next assertion
});
test("leverage floor result is always sufficient to afford the minimum order", () => {
  for (const alloc of [10, 10.5, 11, 12, 15, 25, 100, 5000]) {
    const L = getLeverageFloorForAllocation(alloc, 10);
    assert.ok(L >= 1 && L <= MAX_AUTO_LEVERAGE);
    assert.ok(10.1 * (1 / L + BOT_TAKER_FEE_RATE) <= alloc + 1e-9 || L === MAX_AUTO_LEVERAGE, `alloc ${alloc} L ${L}`);
  }
});
test("effective leverage never lowers the user's choice", () => {
  assert.equal(getEffectiveLeverage(5, 10_000), 5);
  assert.equal(getEffectiveLeverage(1, 10_000), 1);
  assert.equal(getEffectiveLeverage(1, 10), 2);
});
test("order quantity rounds down to the affordable tick instead of rejecting a valid signal", () => {
  const rules = { base_dp: 2, base_tick: 0.01, base_min: 0.01, min_notional: 10 };
  const quantity = getOrderQuantityForNotional(14.9925, 100, rules)!;
  assert.equal(quantity, 0.14);
  assert.ok(quantity * 100 * (1 + BOT_TAKER_FEE_RATE) <= 15);
});
test("order quantity still rounds up when the exchange minimum requires it", () => {
  const rules = { base_dp: 2, base_tick: 0.01, base_min: 0.01, min_notional: 10 };
  const quantity = getOrderQuantityForNotional(9, 100, rules)!;
  assert.equal(quantity, 0.1);
  assert.ok(quantity * 100 >= rules.min_notional);
});
test("DCA budget covers one exchange tick and fees but not an undersized configured buy", () => {
  const params = {
    strategyBudget: 100,
    minimumOrderNotional: 10,
    price: 100,
    marginPerNotional: 1 + BOT_TAKER_FEE_RATE,
    quantityStep: 0.01,
  };
  const defaultBuyBudget = getDcaExecutionMarginBudget({
    ...params,
    buyMarginBudget: 10,
  });
  assert.ok(defaultBuyBudget >= 10 * (1 + BOT_TAKER_FEE_RATE));
  assert.equal(
    getDcaExecutionMarginBudget({ ...params, buyMarginBudget: 0.01 }) <
      10 * (1 + BOT_TAKER_FEE_RATE),
    true,
  );
});
test("10 USDT trades: raised to the exchange minimum within the risk ceiling", () => {
  const L = getEffectiveLeverage(1, 10);
  const s = computeRiskSizedNotional({ ...base, budget: 10, available: 10, leverage: L });
  assert.equal(s.skip, null);
  assert.equal(s.bumped, true);
  assert.ok(s.notional >= 10);
  assert.ok(s.notional * 0.005 <= 10 * 0.02, "risk of the bumped order stays under 2% of the allocation");
  assert.ok(s.notional * (1 / L + BOT_TAKER_FEE_RATE) <= 10, "affordable");
});

test("very volatile symbol on a tiny allocation is skipped for risk, not traded blindly", () => {
  const s = computeRiskSizedNotional({ ...base, stopFrac: 0.05, budget: 10, available: 10, leverage: 2 });
  assert.equal(s.skip, "risk_too_high");
  assert.equal(s.notional, 0);
});

test("no upper limit: notional scales linearly with the allocation (no hidden cap)", () => {
  const at = (budget: number) => computeRiskSizedNotional({ ...base, budget, available: budget, leverage: 1 }).notional;
  for (const k of [10, 100, 1000]) {
    assert.ok(Math.abs(at(1000 * k) / at(1000) - k) < 1e-9, `x${k}`);
  }
  assert.ok(at(10_000_000) > 1_000_000);
});

test("risk never exceeds the configured fraction once above the minimum order", () => {
  for (const budget of [200, 5000, 250_000]) {
    const s = computeRiskSizedNotional({ ...base, budget, available: budget, leverage: 3 });
    assert.equal(s.bumped, false);
    assert.ok(s.notional * base.stopFrac <= budget * base.riskFraction + 1e-9);
  }
});

test("exchange per-order maximum is respected", () => {
  const s = computeRiskSizedNotional({ ...base, budget: 1_000_000, available: 1_000_000, leverage: 5, maxNotional: 50_000 });
  assert.equal(s.notional, 50_000);
});

test("available margin below the allocation limits the position", () => {
  const full = computeRiskSizedNotional({ ...base, budget: 1000, available: 1000, leverage: 1 });
  const part = computeRiskSizedNotional({ ...base, budget: 1000, available: 100, leverage: 1 });
  assert.ok(part.notional < full.notional);
});
