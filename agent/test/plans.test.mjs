import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseIntent } from "../dist/parser.js";
import {
  findMatchingPlan,
  intervalSecondsToTicks,
  DueDedup,
  PlanRegistry,
  InMemoryPlanStore,
  FilePlanStore,
  approveCeiling,
  buildSchedule,
  cancelPlanOnChain,
  PlanRegistryError,
} from "../dist/plans.js";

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

// --- Local plan registry -------------------------------------------------

const USDC = "0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8";
const ROUTER = "0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3";
const T0 = 1_800_000_000_000;

function makeRegistry(store = new InMemoryPlanStore()) {
  let n = 0;
  return new PlanRegistry(store, { now: () => T0, idGen: () => `test-plan-${++n}` });
}

function createArgs(overrides = {}) {
  const intent = parseIntent(`pay 5 USDC to ${PAYEE} every week, 4 times`);
  return {
    intent,
    resolvedPayee: PAYEE,
    payer: PAYER,
    ceiling: approveCeiling({ amountUsdc: 5_000_000n, payments: 4, tokenOut: USDC, spender: ROUTER, approvedAt: T0 }),
    tokenIn: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
    amountInPerInstalment: 2_000_000_000_000n,
    ...overrides,
  };
}

test("registry: create schedules instalments and approves the full ceiling", () => {
  const reg = makeRegistry();
  const plan = reg.createPlan(createArgs());
  assert.equal(plan.status, "active");
  assert.equal(plan.payments, 4);
  assert.equal(plan.paymentsDone, 0);
  assert.equal(plan.ceiling.ceilingUsdc, 20_000_000n);
  assert.equal(reg.remainingCeiling(plan), 20_000_000n);
  assert.equal(plan.instalments.length, 4);
  assert.equal(plan.instalments[0].dueAt, T0 + 604800 * 1000);
  assert.equal(plan.instalments[3].dueAt, T0 + 4 * 604800 * 1000);
  assert.equal(plan.nextDueAt, plan.instalments[0].dueAt);
  assert.equal(reg.listPlans().length, 1);
  assert.equal(reg.getPlan(plan.planId).payee, PAYEE);
});

test("registry: ceiling below plan total is rejected (approve a ceiling, pay per use)", () => {
  const reg = makeRegistry();
  const low = approveCeiling({ amountUsdc: 5_000_000n, payments: 2, tokenOut: USDC, spender: ROUTER, approvedAt: T0 });
  assert.throws(
    () => reg.createPlan(createArgs({ ceiling: low })),
    (e) => e instanceof PlanRegistryError && e.code === "CEILING_TOO_LOW",
  );
  assert.equal(reg.listPlans().length, 0);
});

test("registry: duplicate active subscription is rejected", () => {
  const reg = makeRegistry();
  reg.createPlan(createArgs());
  assert.throws(() => reg.createPlan(createArgs()), (e) => e.code === "DUPLICATE_PLAN");
});

test("registry: due instalments respect schedule and pause", () => {
  const reg = makeRegistry();
  const plan = reg.createPlan(createArgs());
  assert.equal(reg.dueInstalments(T0).length, 0);
  const due = reg.dueInstalments(T0 + 604800 * 1000);
  assert.equal(due.length, 1);
  assert.equal(due[0].instalment.index, 0);
  reg.pausePlan(plan.planId);
  assert.equal(reg.dueInstalments(T0 + 604800 * 1000).length, 0);
  reg.resumePlan(plan.planId);
  assert.equal(reg.dueInstalments(T0 + 604800 * 1000).length, 1);
});

test("registry: failed instalment stays due for retry (watcher never skips ahead)", () => {
  const reg = makeRegistry();
  const plan = reg.createPlan(createArgs());
  const dueAt = T0 + 604800 * 1000;
  reg.recordInstalmentFailure(plan.planId, { instalmentIndex: 0, status: "failed", swapTxHash: "0xswap0" });
  const due = reg.dueInstalments(dueAt);
  assert.equal(due.length, 1);
  assert.equal(due[0].instalment.index, 0); // retry instalment 0, not instalment 1
  assert.equal(due[0].instalment.status, "failed");
  reg.recordInstalmentFailure(plan.planId, { instalmentIndex: 0, status: "pending_reconcile" });
  assert.equal(reg.dueInstalments(dueAt)[0].instalment.status, "pending_reconcile");
  // After the retry settles, the next instalment becomes the due one.
  reg.recordSettlement(plan.planId, {
    instalmentIndex: 0,
    swapTxHash: "0xswap0",
    payTxHash: "0xpay0",
    amountUsdc: 5_000_000n,
    settledAt: dueAt,
  });
  assert.equal(reg.dueInstalments(dueAt).length, 0);
  assert.equal(reg.dueInstalments(dueAt + 604800 * 1000)[0].instalment.index, 1);
});

test("registry: recordSettlement advances schedule, spends ceiling, completes at the end", () => {
  const reg = makeRegistry();
  const plan = reg.createPlan(createArgs());
  let updated = reg.recordSettlement(plan.planId, {
    instalmentIndex: 0,
    swapTxHash: "0xswap0",
    payTxHash: "0xpay0",
    amountUsdc: 5_000_000n,
    settledAt: T0 + 604800 * 1000,
  });
  assert.equal(updated.paymentsDone, 1);
  assert.equal(updated.spentUsdc, 5_000_000n);
  assert.equal(reg.remainingCeiling(updated), 15_000_000n);
  assert.equal(updated.nextDueAt, T0 + 2 * 604800 * 1000);
  assert.equal(updated.status, "active");
  // Idempotent replay with the same pay hash never double-counts.
  updated = reg.recordSettlement(plan.planId, {
    instalmentIndex: 0,
    swapTxHash: "0xswap0",
    payTxHash: "0xpay0",
    amountUsdc: 5_000_000n,
  });
  assert.equal(updated.paymentsDone, 1);
  // A different pay hash for a settled instalment is refused.
  assert.throws(
    () =>
      reg.recordSettlement(plan.planId, {
        instalmentIndex: 0,
        swapTxHash: "0xswapX",
        payTxHash: "0xpayX",
        amountUsdc: 5_000_000n,
      }),
    (e) => e.code === "INSTALMENT_ALREADY_SETTLED",
  );
  // Out-of-order settlement is refused.
  assert.throws(
    () =>
      reg.recordSettlement(plan.planId, {
        instalmentIndex: 2,
        swapTxHash: "0xswap2",
        payTxHash: "0xpay2",
        amountUsdc: 5_000_000n,
      }),
    (e) => e.code === "INSTALMENT_OUT_OF_ORDER",
  );
  for (const i of [1, 2, 3]) {
    updated = reg.recordSettlement(plan.planId, {
      instalmentIndex: i,
      swapTxHash: `0xswap${i}`,
      payTxHash: `0xpay${i}`,
      amountUsdc: 5_000_000n,
      settledAt: T0 + (i + 1) * 604800 * 1000,
    });
  }
  assert.equal(updated.status, "completed");
  assert.equal(updated.nextDueAt, null);
  assert.equal(reg.dueInstalments(T0 + 99 * 604800 * 1000).length, 0);
  assert.equal(reg.spentSince(T0), 20_000_000n);
});

test("registry: cancel is terminal and blocks settlement; invalid transitions reject", () => {
  const reg = makeRegistry();
  const plan = reg.createPlan(createArgs());
  const cancelled = reg.cancelPlan(plan.planId);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.nextDueAt, null);
  assert.equal(cancelled.instalments[0].status, "cancelled");
  assert.throws(() => reg.cancelPlan(plan.planId), (e) => e.code === "INVALID_TRANSITION");
  assert.throws(() => reg.resumePlan(plan.planId), (e) => e.code === "INVALID_TRANSITION");
  assert.throws(
    () =>
      reg.recordSettlement(plan.planId, {
        instalmentIndex: 0,
        swapTxHash: "0xs",
        payTxHash: "0xp",
        amountUsdc: 5_000_000n,
      }),
    (e) => e.code === "INVALID_TRANSITION",
  );
  assert.throws(() => reg.pausePlan("nope"), (e) => e.code === "PLAN_NOT_FOUND");
});

test("registry: file store persists plans across registry instances", () => {
  const dir = mkdtempSync(join(tmpdir(), "setpay-plans-"));
  try {
    const path = join(dir, "state.json");
    const reg1 = makeRegistry(new FilePlanStore(path));
    const plan = reg1.createPlan(createArgs());
    reg1.recordSettlement(plan.planId, {
      instalmentIndex: 0,
      swapTxHash: "0xswap0",
      payTxHash: "0xpay0",
      amountUsdc: 5_000_000n,
      settledAt: T0 + 604800 * 1000,
    });
    const reg2 = makeRegistry(new FilePlanStore(path));
    const reloaded = reg2.getPlan(plan.planId);
    assert.equal(reloaded.paymentsDone, 1);
    assert.equal(reloaded.spentUsdc, 5_000_000n);
    assert.equal(reloaded.ceiling.ceilingUsdc, 20_000_000n);
    assert.equal(reloaded.instalments[0].payTxHash, "0xpay0");
    assert.equal(typeof reloaded.amountUsdc, "bigint");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildSchedule: one-time plans are due immediately", () => {
  const s = buildSchedule({ createdAt: T0, intervalSeconds: 0, payments: 1 });
  assert.equal(s[0].dueAt, T0);
});

test("cancelPlanOnChain writes cancelPlan and verifies the receipt", async () => {
  const calls = [];
  const ok = await cancelPlanOnChain({
    planId: 2n,
    publicClient: { waitForTransactionReceipt: async () => ({ status: "success" }) },
    walletClient: {
      writeContract: async (args) => {
        calls.push(args);
        return "0xcancel";
      },
    },
  });
  assert.equal(ok.cancelTxHash, "0xcancel");
  assert.equal(calls[0].functionName, "cancelPlan");
  assert.deepEqual(calls[0].args, [2n]);
  await assert.rejects(
    cancelPlanOnChain({
      planId: 2n,
      publicClient: { waitForTransactionReceipt: async () => ({ status: "reverted" }) },
      walletClient: { writeContract: async () => "0xbad" },
    }),
    /reverted/,
  );
});
