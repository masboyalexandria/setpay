import { test } from "node:test";
import assert from "node:assert/strict";
import { parseIntent } from "../dist/parser.js";
import { findMatchingPlan, intervalSecondsToTicks, DueDedup } from "../dist/plans.js";

const PAYER = "0xDa73D520b61D41629ae133F4cf0C1d563eD85123";
const PAYEE = "0x1111111111111111111111111111111111111111";

test("interval seconds -> Cron100 ticks (120s per tick, min 1)", () => {
  assert.equal(intervalSecondsToTicks(604800), 5040n);
  assert.equal(intervalSecondsToTicks(86400), 720n);
  assert.equal(intervalSecondsToTicks(3600), 30n);
  assert.equal(intervalSecondsToTicks(0), 1n);
});

test("matching is exact: payer + payee + amount + interval, active only", () => {
  const intent = parseIntent(`pay 5 USDC to ${PAYEE} every week, 4 times`);
  const plan = {
    planId: 3n,
    payer: PAYER,
    payee: PAYEE,
    amount: 5_000_000n,
    intervalTicks: 5040n,
    paymentsLeft: 4n,
    nextDueTick: 999n,
    active: true,
  };
  assert.equal(findMatchingPlan(intent, PAYEE, PAYER, [plan])?.planId, 3n);
  assert.equal(findMatchingPlan(intent, PAYEE, PAYER, [{ ...plan, amount: 6_000_000n }]), null);
  assert.equal(findMatchingPlan(intent, PAYEE, PAYER, [{ ...plan, active: false }]), null);
  assert.equal(findMatchingPlan(intent, PAYEE, "0x9999999999999999999999999999999999999999", [plan]), null);
  assert.equal(findMatchingPlan(intent, PAYEE, PAYER, [{ ...plan, intervalTicks: 720n }]), null);
});

test("due dedup claims each (planId, tick) once", () => {
  const d = new DueDedup();
  assert.equal(d.claim(3n, 100n), true);
  assert.equal(d.claim(3n, 100n), false);
  assert.equal(d.claim(3n, 101n), true);
  assert.equal(d.claim(4n, 100n), true);
});
