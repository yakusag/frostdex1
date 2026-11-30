import assert from "node:assert/strict";
import test from "node:test";
import { computeRSI, getBasePrecisionFromTick, getRemainingBotBudget, getTrendDecision, getGridDecision, getDcaDecision, getSignalDecision } from "../app/utils/bot-strategy.ts";
import type { Candle } from "../app/components/BotChart.tsx";
function makeCandles(count: number, closeAt: (i: number) => number): Candle[] {
  return Array.from({ length: count }, (_, i) => { const close=closeAt(i), previous=i?closeAt(i-1):close;
    return {t:i*900_000,o:previous,h:Math.max(previous,close)*1.002,l:Math.min(previous,close)*0.998,c:close,v:100+(i%7)*5}; });
}
test("Orderly base tick converts to the correct quantity precision",()=>{assert.equal(getBasePrecisionFromTick(0.001),3);assert.equal(getBasePrecisionFromTick(0.00001),5);assert.equal(getBasePrecisionFromTick(1e-8),8);assert.equal(getBasePrecisionFromTick(1),0);});
test("invalid base tick cannot produce a quantity precision",()=>{assert.equal(Number.isNaN(getBasePrecisionFromTick(0)),true);assert.equal(Number.isNaN(getBasePrecisionFromTick("invalid")),true);});
test("simulation budget never exceeds allocation or falls below zero",()=>{assert.equal(getRemainingBotBudget(100,10,5),100);assert.equal(getRemainingBotBudget(100,-80,-10),10);assert.equal(getRemainingBotBudget(100,-120,0),0);assert.equal(getRemainingBotBudget(0,0,0),0);});
test("trend strategy refuses a persistent downtrend",()=>{const candles=makeCandles(100,i=>200-i*0.4);assert.deepEqual(getTrendDecision(candles,99,false),{buy:false,sell:false});});
test("trend strategy confirms a rising regime and breakout",()=>{const candles=makeCandles(100,i=>100+i*0.12+Math.sin(i*1.2)*0.5+(i===99?0.6:0));candles[99].v=220;assert.equal(getTrendDecision(candles,99,false).buy,true);});
test("grid strategy does not buy into a strong directional drift",()=>{const candles=makeCandles(100,i=>100+i*0.5);assert.equal(getGridDecision(candles,99,10,false).buy,false);});
test("DCA will not average up above its existing entry",()=>{const candles=makeCandles(100,i=>100+i*0.12);assert.equal(getDcaDecision(candles,99,true,true,95).buy,false);});

test("DCA can exit a position even when the next averaging interval has not elapsed", () => {
  const candles = makeCandles(100, (i) => 100 + i * 0.12);
  const decision = getDcaDecision(candles, 99, false, true, 100);
  assert.equal(decision.buy, false);
  assert.equal(decision.sell, true);
});

test("signal strategy rejects weak or missing volume confirmation", () => {
  const candles = makeCandles(100, (i) => 100 + i * 0.1 + Math.sin(i * 1.2) * 0.4);
  candles[99].v = 0;
  assert.equal(getSignalDecision(candles, 99, {}, false).buy, false);
});

test("DCA never opens a new buy before its configured interval", () => {
  const candles = makeCandles(100, (i) => 100 + i * 0.12);
  const decision = getDcaDecision(candles, 99, false, false, 0);
  assert.equal(decision.buy, false);
});


test("RSI remains neutral when prices are completely flat", () => {
  const candles = makeCandles(30, () => 100);
  const rsi = computeRSI(candles, 14);
  assert.equal(rsi[29], 50);
});

import { getMinimumAllocationToTrade, BOT_TAKER_FEE_RATE } from "../app/utils/bot-strategy.ts";

test("minimum allocation: default 1x leverage needs much more than the 10 USDT form minimum", () => {
  const near = (a: number, b: number) => Math.abs(a - b) < 0.1;
  assert.ok(near(getMinimumAllocationToTrade("trend", 1, 10), 40.02));
  assert.ok(near(getMinimumAllocationToTrade("rotation", 1, 10), 66.7));
  assert.ok(near(getMinimumAllocationToTrade("sniper", 1, 10), 100.05));
  assert.ok(near(getMinimumAllocationToTrade("rotation", 5, 10), 13.37));
  assert.equal(getMinimumAllocationToTrade("grid", 1, 0), 0);
});

test("minimum allocation matches the actual sizing rule: trades at the threshold, drops just below it", () => {
  const share: Record<string, number> = { trend: 0.25, rotation: 0.15 };
  for (const strategy of ["trend", "rotation"]) {
    for (const lev of [1, 2, 5]) {
      const need = getMinimumAllocationToTrade(strategy, lev, 10);
      const notional = (budget: number) => (budget * share[strategy]) / (1 / lev + BOT_TAKER_FEE_RATE);
      assert.ok(notional(need * 1.001) >= 10, `${strategy} ${lev}x should trade at ${need.toFixed(2)}`);
      assert.ok(notional(need * 0.99) < 10, `${strategy} ${lev}x must be dropped below ${need.toFixed(2)}`);
    }
  }
});

test("minimum allocation: DCA is about the per-buy amount, default 10 USDT at 1x is just short of the minimum order", () => {
  assert.ok(getMinimumAllocationToTrade("dca", 1, 10, 10) > 0);
  assert.equal(getMinimumAllocationToTrade("dca", 1, 10, 12), 0);
});
