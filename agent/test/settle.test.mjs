import { test } from "node:test";
import assert from "node:assert/strict";
import { settleInstalment, GuardrailRejection } from "../dist/settle.js";

const PAYEE = "0x1111111111111111111111111111111111111111";
const STRANGER = "0x2222222222222222222222222222222222222222";

function basePlan(overrides = {}) {
  return {
    planId: "7",
    payee: PAYEE,
    amountUsdc: 5_000_000n, // 5 USDC
    payments: 4,
    paymentsDone: 0,
    tokenIn: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
    amountInPerInstalment: 10_000_000_000_000n,
    ...overrides,
  };
}

function fakes({ swapOut = 3_800_000_000n } = {}) {
  const calls = [];
  return {
    calls,
    executeSwap: async (amountIn) => {
      calls.push(["swap", amountIn]);
      return { swapTxHash: "0xswap", amountOutUsdc: swapOut, routing: "CLASSIC" };
    },
    transferUsdc: async (to, amount) => {
      calls.push(["pay", to, amount]);
      return "0xpay";
    },
  };
}

const guardrails = { dailyCapUsdc: 100_000_000n, killSwitch: false };
const ledger0 = { spentTodayUsdc: 0n, paidUnderPlanUsdc: 0n };

test("happy path: swap then pay exactly the plan amount, ledger advances", async () => {
  const f = fakes();
  const res = await settleInstalment({ plan: basePlan(), guardrails, ledger: ledger0, ...f });
  assert.equal(res.swapTxHash, "0xswap");
  assert.equal(res.payTxHash, "0xpay");
  assert.equal(res.amountPaidUsdc, 5_000_000n);
  assert.equal(res.paymentsDone, 1);
  assert.equal(res.ledger.spentTodayUsdc, 5_000_000n);
  assert.deepEqual(f.calls.map((c) => c[0]), ["swap", "pay"]);
  assert.equal(f.calls[1][1], PAYEE);
});

test("kill switch rejects before any swap", async () => {
  const f = fakes();
  await assert.rejects(
    settleInstalment({ plan: basePlan(), guardrails: { ...guardrails, killSwitch: true }, ledger: ledger0, ...f }),
    (e) => e instanceof GuardrailRejection && e.code === "KILL_SWITCH",
  );
  assert.equal(f.calls.length, 0);
});

test("completed plan rejects", async () => {
  const f = fakes();
  await assert.rejects(
    settleInstalment({ plan: basePlan({ paymentsDone: 4 }), guardrails, ledger: ledger0, ...f }),
    (e) => e.code === "PLAN_COMPLETE",
  );
});

test("instalment above plan.amount rejects (per-instalment cap)", async () => {
  const f = fakes();
  await assert.rejects(
    settleInstalment({ plan: basePlan(), guardrails, ledger: ledger0, requestedAmountUsdc: 6_000_000n, ...f }),
    (e) => e.code === "INSTALMENT_CAP",
  );
  assert.equal(f.calls.length, 0);
});

test("daily cap rejects whole instalment, never partial", async () => {
  const f = fakes();
  const logs = [];
  await assert.rejects(
    settleInstalment({
      plan: basePlan(),
      guardrails,
      ledger: { spentTodayUsdc: 98_000_000n, paidUnderPlanUsdc: 0n },
      log: (e) => logs.push(e),
      ...f,
    }),
    (e) => e.code === "DAILY_CAP",
  );
  assert.equal(f.calls.length, 0);
  assert.equal(logs[0].event, "guardrail-rejection");
  assert.equal(logs[0].code, "DAILY_CAP");
});

test("plan cap rejects when cumulative would exceed amount*payments", async () => {
  const f = fakes();
  await assert.rejects(
    settleInstalment({
      plan: basePlan({ paymentsDone: 3 }),
      guardrails,
      ledger: { spentTodayUsdc: 0n, paidUnderPlanUsdc: 16_000_000n },
      ...f,
    }),
    (e) => e.code === "PLAN_CAP",
  );
});

test("payee outside the plan allowlist rejects (rogue-paywall pattern)", async () => {
  const f = fakes();
  await assert.rejects(
    settleInstalment({ plan: basePlan(), guardrails, ledger: ledger0, payTo: STRANGER, ...f }),
    (e) => e.code === "PAYEE_NOT_ALLOWLISTED",
  );
  assert.equal(f.calls.length, 0);
});

test("swap output below the instalment rejects — no partial payment", async () => {
  const f = fakes({ swapOut: 4_000_000n });
  await assert.rejects(
    settleInstalment({ plan: basePlan(), guardrails, ledger: ledger0, ...f }),
    (e) => e.code === "INSUFFICIENT_SWAP_OUTPUT",
  );
  assert.deepEqual(f.calls.map((c) => c[0]), ["swap"]); // pay never attempted
});
