import assert from "node:assert/strict";
import { test } from "node:test";
import { runBacktest } from "../app/utils/backtest";
import {
  computeRSI,
  getDcaDecision,
  getRotationDecision,
  getSignalDecision,
  getTrendDecision,
} from "../app/utils/bot-strategy";

type C = { t: number; o: number; h: number; l: number; c: number; v: number };

function series(
  seed: number,
  n = 500,
  drift = 0.0005,
  vol = 0.012,
  intervalMs = 3_600_000,
): C[] {
  let s = seed;
  const rnd = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  let p = 100;
  const out: C[] = [];
  for (let i = 0; i < n; i++) {
    const z = (rnd() + rnd() + rnd() + rnd() - 2) * 1.7;
    const o = p;
    p = p * Math.exp(drift + vol * z);
    out.push({
      t: 1_700_000_000_000 + i * intervalMs,
      o,
      c: p,
      h: Math.max(o, p) * (1 + rnd() * 0.004),
      l: Math.min(o, p) * (1 - rnd() * 0.004),
      v: 1000 * (0.6 + rnd()),
    });
  }
  return out;
}

test("computeRSI matches the published Wilder/StockCharts reference values", () => {
  const closes = [
    44.3389, 44.0902, 44.1497, 43.6124, 44.3278, 44.8264, 45.0955, 45.4245,
    45.8433, 46.0826, 45.8931, 46.0328, 45.614, 46.282, 46.282, 46.0028,
    46.0328, 46.4116, 46.2222, 45.6439, 46.2122, 46.2521, 45.7138, 46.4515,
    45.7835, 45.3548, 44.0288,
  ];
  const ref: Record<number, number> = {
    14: 70.53,
    15: 66.32,
    16: 66.55,
    17: 69.41,
    18: 66.36,
    19: 57.97,
  };
  const rsi = computeRSI(
    closes.map((c, t) => ({ t, o: c, h: c, l: c, c, v: 1 })) as never,
    14,
  );
  for (const [i, v] of Object.entries(ref)) {
    assert.ok(
      Math.abs(rsi[Number(i)] - v) < 0.01,
      `RSI[${i}] = ${rsi[Number(i)].toFixed(3)}, expected ${v}`,
    );
  }
});

type Decide = (c: C[], i: number) => { buy: boolean };
const strategies: [string, Decide][] = [
  [
    "signal",
    (c, i) =>
      getSignalDecision(
        c as never,
        i,
        {
          rsiPeriod: 14,
          rsiOversold: 35,
          rsiOverbought: 68,
          emaFast: 9,
          emaSlow: 21,
        },
        false,
      ),
  ],
  ["trend", (c, i) => getTrendDecision(c as never, i, false)],
  ["rotation", (c, i) => getRotationDecision(c as never, i, false)],
  ["dca", (c, i) => getDcaDecision(c as never, i, true, false, 0)],
];

for (const [name, decide] of strategies) {
  test(`backtest "${name}" enters exactly where the live ${name} bot decides to buy`, () => {
    let checked = false;
    for (let seed = 1; seed <= 300 && !checked; seed++) {
      const candles = series(seed);
      let first = -1;
      for (let i = 50; i < candles.length; i++)
        if (decide(candles, i).buy) {
          first = i;
          break;
        }
      if (first < 0) continue;
      const res = runBacktest(
        candles as never,
        name as never,
        {},
        1000,
        1,
        "1h",
      );
      const firstBuy = res.signals.find((s) => s.side === "BUY");
      assert.ok(
        firstBuy,
        `${name}: live logic buys at candle ${first} but the backtest never bought`,
      );
      assert.equal(
        firstBuy!.t,
        candles[first].t,
        `${name}: first backtest BUY must be the first live BUY`,
      );
      checked = true;
    }
    assert.ok(
      checked,
      `no synthetic series produced a ${name} buy; test data too weak`,
    );
  });
}

test("backtest DCA no longer buys blindly on a timer in a falling market", () => {
  const falling = series(5, 400, -0.004, 0.003);
  const res = runBacktest(falling as never, "dca", {}, 1000, 1, "1h");
  assert.equal(
    res.totalTrades + res.signals.filter((s) => s.side === "BUY").length,
    0,
  );
});

test("Capital Rotation backtest signals do not depend on candles after the signal", () => {
  const candles = series(29, 360, 0.0005, 0.012, 60_000);
  const changedFuture = candles.map((candle, index) =>
    index < 301
      ? candle
      : {
          ...candle,
          o: candle.o * 1.4,
          h: candle.h * 1.4,
          l: candle.l * 1.4,
          c: candle.c * 1.4,
        },
  );
  const baseline = runBacktest(
    candles as never,
    "capitalRotation",
    {},
    1000,
    1,
    "1m",
  );
  const altered = runBacktest(
    changedFuture as never,
    "capitalRotation",
    {},
    1000,
    1,
    "1m",
  );
  const cutoff = candles[300].t;
  assert.deepEqual(
    altered.signals.filter((signal) => signal.t <= cutoff),
    baseline.signals.filter((signal) => signal.t <= cutoff),
  );
  assert.ok(Number.isFinite(baseline.totalReturn));
  assert.ok(Number.isFinite(baseline.slippagePaid));
});
