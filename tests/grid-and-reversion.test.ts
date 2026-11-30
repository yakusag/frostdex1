import assert from "node:assert/strict";
import { test } from "node:test";
import { runBacktest } from "../app/utils/backtest";
import { getGridDecision } from "../app/utils/bot-strategy";
import { DEFAULT_PARAMS, scoreCandidate } from "../shared/rotation/engine";

// ---------------------------------------------------------------- GRID
// Sideways market oscillating between ~90 and ~110.
function sideways(n = 400) {
  const out: { t: number; o: number; h: number; l: number; c: number; v: number }[] = [];
  let prev = 100;
  for (let i = 0; i < n; i++) {
    const c = 100 + 10 * Math.sin(i / 6);
    out.push({ t: 1_700_000_000_000 + i * 3_600_000, o: prev, c, h: Math.max(prev, c) + 0.2, l: Math.min(prev, c) - 0.2, v: 1000 });
    prev = c;
  }
  return out;
}
const LOWER = 90, UPPER = 110;

test("grid buys only on a bounce off a grid line in the lower half of the range", () => {
  const candles = sideways();
  const step = (UPPER - LOWER) / 10;
  let buys = 0;
  for (let i = 50; i < candles.length; i++) {
    if (!getGridDecision(candles as never, i, 10, false, LOWER, UPPER).buy) continue;
    buys++;
    const c = candles[i];
    const touched = Array.from({ length: 11 }, (_, k) => LOWER + k * step).some((line) => c.l <= line + 0.5 && c.c > line);
    assert.ok(touched, `buy at ${i} is not a bounce off any grid line`);
    assert.ok(c.c <= LOWER + (UPPER - LOWER) * 0.5 + step, `buy at ${i} (${c.c.toFixed(2)}) is not in the lower half`);
  }
  assert.ok(buys > 0, "grid never bought in an ideal sideways market");
});

test("grid sells once price is one full grid step above its entry", () => {
  const candles = sideways();
  const step = (UPPER - LOWER) / 10;
  const i = Array.from({ length: candles.length - 50 }, (_, k) => k + 50).find((k) => getGridDecision(candles as never, k, 10, false, LOWER, UPPER).buy)!;
  const entry = candles[i].c;
  const j = candles.findIndex((c, k) => k > i && c.c >= entry + step);
  assert.ok(j > i);
  assert.equal(getGridDecision(candles as never, j, 10, true, LOWER, UPPER, entry).sell, true);
  // and without a position there is nothing to sell
  assert.equal(getGridDecision(candles as never, j, 10, false, LOWER, UPPER, 0).sell, false);
});

test("grid refuses to trade when one step cannot cover round-trip fees", () => {
  const candles = sideways();
  for (let i = 50; i < candles.length; i++) {
    // 200 steps over a 20-wide range = 0.1 per step = ~0.1% of price < 3 x taker fee
    assert.equal(getGridDecision(candles as never, i, 200, false, LOWER, UPPER).buy, false);
  }
});

test("grid count now really changes the grid: different counts buy at different candles", () => {
  const candles = sideways();
  const buyIdx = (g: number) => candles.map((_, i) => i).filter((i) => i >= 50 && getGridDecision(candles as never, i, g, false, LOWER, UPPER).buy);
  const a = buyIdx(5), b = buyIdx(12);
  assert.ok(a.length > 0 && b.length > 0);
  assert.notDeepEqual(a, b);
});

test("grid backtest cycles in a sideways market and never buys in the upper half", () => {
  const candles = sideways();
  const res = runBacktest(candles as never, "grid", { grids: 10, lower: LOWER, upper: UPPER }, 1000, 1, "1h");
  const buys = res.signals.filter((s) => s.side === "BUY");
  assert.ok(buys.length >= 2, `expected several grid cycles, got ${buys.length}`);
  assert.ok(buys.every((s) => s.price <= 103), "grid bought above the middle of its range");
  assert.ok(res.signals.some((s) => s.side === "SELL"));
});

// ------------------------------------------------------ MEAN REVERSION
const ranging = {
  regime: "RANGING" as const, efficiencyRatio: 0.12, volatilityRatio: 0.9,
  atrPct: 0.001, mtfBias: 0, mtfAgreement: 0.33, forecastSigma: 0.001, cusumSignal: 0, regimeConfidence: 0.7,
  regimeProbabilities: { TRENDING: 0.1, RANGING: 0.7, HIGH_VOL: 0.1, TRANSITION: 0.1 },
};
const rev = (pUp: number, distZ: number) =>
  scoreCandidate({ symbol: "R", price: 100, pUp, sigma: 0.001, distZ, analysis: ranging }, 100, DEFAULT_PARAMS);

test("reversion probability grows with the stretch", () => {
  const p = [1.6, 2.2, 3.5].map((z) => rev(0.6, z).pSide);
  assert.ok(p[0] < p[1] && p[1] < p[2], p.join(" < "));
  assert.ok([1.6, 2.2, 3.5].every((z) => rev(0.6, z).side === "SHORT"));
});

test("a model that agrees with the reversion lifts confidence above one that disagrees", () => {
  const agree = rev(0.35, 2.5), disagree = rev(0.65, 2.5);
  assert.equal(agree.side, "SHORT");
  assert.equal(disagree.side, "SHORT");
  assert.ok(agree.pSide > disagree.pSide);
});

test("reversion no longer takes the model's opposite probability (old behaviour made it unreachable)", () => {
  const c = rev(0.7, 2.1); // model says up, price stretched above the mean => SHORT
  assert.equal(c.side, "SHORT");
  assert.ok(c.pSide > 1 - 0.7, `pSide ${c.pSide.toFixed(3)} should exceed the old value 0.300`);
});

test("agreeing model + strong stretch gives a tradable (positive) score, on both sides", () => {
  const short = rev(0.35, 3);
  assert.equal(short.side, "SHORT");
  assert.ok(short.score > 0, `short score ${short.score}`);
  const long = rev(0.65, -3);
  assert.equal(long.side, "LONG");
  assert.ok(long.score > 0, `long score ${long.score}`);
});

test("a disagreeing model with a weak stretch still stays flat (no blind fade)", () => {
  assert.ok(rev(0.8, 1.6).score <= 0);
});
