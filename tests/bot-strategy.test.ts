import assert from "node:assert/strict";
import test from "node:test";
import { getBasePrecisionFromTick, getRemainingBotBudget } from "../app/utils/bot-strategy.ts";

test("Orderly base tick converts to the correct quantity precision", () => {
  assert.equal(getBasePrecisionFromTick(0.001), 3);
  assert.equal(getBasePrecisionFromTick(0.00001), 5);
  assert.equal(getBasePrecisionFromTick(1e-8), 8);
  assert.equal(getBasePrecisionFromTick(1), 0);
});

test("invalid base tick cannot produce a quantity precision", () => {
  assert.equal(Number.isNaN(getBasePrecisionFromTick(0)), true);
  assert.equal(Number.isNaN(getBasePrecisionFromTick("invalid")), true);
});

test("simulation budget never exceeds allocation or falls below zero", () => {
  assert.equal(getRemainingBotBudget(100, 10, 5), 100);
  assert.equal(getRemainingBotBudget(100, -80, -10), 10);
  assert.equal(getRemainingBotBudget(100, -120, 0), 0);
  assert.equal(getRemainingBotBudget(0, 0, 0), 0);
});
