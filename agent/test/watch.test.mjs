import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pollOnce, runWatch, createWatchState } from "../dist/watch.js";
import { FileSettlementStore, InMemorySettlementStore } from "../dist/settle.js";
import { PlanRegistry, InMemoryPlanStore, FilePlanStore, approveCeiling } from "../dist/plans.js";
import { parseIntent } from "../dist/parser.js";
import { SEPOLIA_UNIVERSAL_ROUTER_2_1_2 } from "../dist/uniswap.js";

const WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
const USDC = "0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8";
const AGENT = "0xDa73D520b61D41629ae133F4cf0C1d563eD85123";
const PAYEE = "0x278808062B12017Ed6418AD1D608Ff842031120b";
const OLD_PAYER = "0x9999999999999999999999999999999999999999"; // legacy plan #1 payer
const NOW = 1_800_000_000_000;
const WEEK_MS = 604800 * 1000;
const AMOUNT_IN = 2_000_000_000_000n;

const permitData = {
  domain: { name: "Permit2", chainId: 11155111, verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3" },
  types: {
    EIP712Domain: [{ name: "name", type: "string" }],
    PermitSingle: [{ name: "spender", type: "address" }],
  },
  values: {
    details: { token: WETH, amount: AMOUNT_IN.toString(), expiration: "1796319041", nonce: "0" },
    spender: SEPOLIA_UNIVERSAL_ROUTER_2_1_2,
    sigDeadline: "1796319041",
  },
};

function fakeUniswap() {
  const calls = [];
  return {
    calls,
    async checkApproval() {
      calls.push("checkApproval");
      return { approval: null, cancel: null };
    },
    async quote() {
      calls.push("quote");
      return {
        routing: "CLASSIC",
        quote: {
          output: { amount: "748000000", token: USDC },
          input: { amount: AMOUNT_IN.toString() },
          swapper: AGENT,
          priceImpact: 0.61,
        },
        permitData,
        fetchedAt: NOW,
      };
    },
    async swap(args) {
      calls.push(["swap", args]);
      return { to: SEPOLIA_UNIVERSAL_ROUTER_2_1_2, data: "0x3593564cdeadbeef", value: "0x0" };
    },
  };
}

function fakeChain() {
  const order = [];
  return {
    order,
    account: {
      address: AGENT,
      signTypedData: async () => {
        order.push("sign");
        return "0xsig";
      },
    },
    publicClient: {
      call: async () => {
        order.push("simulate-swap");
      },
      waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 7n }),
    },
    walletClient: {
      sendTransaction: async (tx) => {
        order.push(["broadcast-swap", tx.to]);
        return "0xswaphash";
      },
    },
  };
}

function makeRegistry(store = new InMemoryPlanStore()) {
  return new PlanRegistry(store, { now: () => NOW });
}

function createPlan(registry, { sentence, payer = AGENT, planId, firstDueAt, payments }) {
  const intent = parseIntent(sentence);
  const amountUsdc = intent.amountWei;
  return registry.createPlan({
    intent,
    resolvedPayee: PAYEE,
    payer,
    ceiling: approveCeiling({
      amountUsdc,
      payments: payments ?? intent.payments,
      tokenOut: USDC,
      spender: SEPOLIA_UNIVERSAL_ROUTER_2_1_2,
      approvedAt: NOW,
    }),
    tokenIn: WETH,
    amountInPerInstalment: AMOUNT_IN,
    planId,
    firstDueAt,
  });
}

function harness({ registry, killSwitch, dailyCapUsdc = 100_000_000n, payDelayMs = 0 } = {}) {
  const client = fakeUniswap();
  const chain = fakeChain();
  const events = [];
  let payeeBalance = 15_000_000n;
  let payCounter = 0;
  const deps = {
    registry,
    agentAddress: AGENT,
    guardrails: { dailyCapUsdc, killSwitch: false },
    killSwitch,
    now: () => NOW,
    store: new InMemorySettlementStore(),
    resolveEns: async () => ({ address: PAYEE, via: "ensv2" }),
    uniswap: { client, ...chain },
    simulatePay: async () => {},
    transferUsdc: async (to, amount) => {
      if (payDelayMs > 0) await new Promise((r) => setTimeout(r, payDelayMs));
      payCounter++;
      payeeBalance += amount;
      return `0x${payCounter.toString(16).padStart(64, "0")}`;
    },
    getReceipt: async () => ({ status: "success" }),
    getPayeeUsdcBalance: async () => payeeBalance,
    ensureFunding: async () => {},
    log: (e) => events.push(e),
  };
  return { deps, client, chain, events, getPayCounter: () => payCounter, getPayeeBalance: () => payeeBalance };
}

function transitions(events, key) {
  return events
    .filter((e) => e.event === "settlement-transition" && e.instalmentKey === key)
    .map((e) => e.to);
}

test("watch: due agent-payer plan executes once through the executor with full transitions", async () => {
  const registry = makeRegistry();
  createPlan(registry, {
    sentence: "pay 5 USDC to setpaydemo.eth every week, 4 times",
    planId: "2",
    firstDueAt: NOW - 1000,
  });
  const h = harness({ registry });
  const res = await pollOnce(h.deps);

  assert.equal(res.dueCount, 1);
  assert.equal(res.settled.length, 1);
  assert.equal(res.settled[0].instalmentKey, "2:0");
  assert.equal(res.settled[0].routing, "CLASSIC");
  assert.equal(res.settled[0].priceImpact, 0.61);
  assert.equal(res.settled[0].resolvedPayee, PAYEE);
  assert.equal(res.settled[0].resolvedVia, "ensv2");
  assert.match(res.settled[0].resultHash, /^0x[0-9a-f]{64}$/);
  assert.equal(h.getPayCounter(), 1);
  assert.equal(h.getPayeeBalance(), 20_000_000n);

  const plan = registry.getPlan("2");
  assert.equal(plan.paymentsDone, 1);
  assert.equal(plan.spentUsdc, 5_000_000n);
  assert.equal(plan.nextDueAt, NOW - 1000 + WEEK_MS);

  // Structured transition logging: REQUESTED -> GUARDRAIL_PASSED -> EXECUTING -> COMPLETED.
  assert.deepEqual(transitions(h.events, "2:0"), ["REQUESTED", "GUARDRAIL_PASSED", "EXECUTING", "COMPLETED"]);
  const completed = h.events.find((e) => e.event === "settlement-transition" && e.to === "COMPLETED");
  assert.equal(completed.resultHash, res.settled[0].resultHash);
  assert.equal(h.events.filter((e) => e.event === "watch-settled").length, 1);
});

test("watch: not-yet-due plan is skipped (no executor call, no payment)", async () => {
  const registry = makeRegistry();
  createPlan(registry, {
    sentence: "pay 5 USDC to setpaydemo.eth every week, 4 times",
    planId: "2",
    firstDueAt: NOW + WEEK_MS,
  });
  const h = harness({ registry });
  const res = await pollOnce(h.deps);

  assert.equal(res.dueCount, 0);
  assert.equal(res.settled.length, 0);
  assert.equal(h.getPayCounter(), 0);
  assert.equal(h.client.calls.length, 0);
  assert.equal(registry.getPlan("2").paymentsDone, 0);
});

test("watch: foreign-payer plan (legacy #1) is skipped, never touched", async () => {
  const registry = makeRegistry();
  createPlan(registry, {
    sentence: "pay 5 USDC to setpaydemo.eth every week, 4 times",
    payer: OLD_PAYER,
    planId: "1",
    firstDueAt: NOW - 1000,
  });
  const h = harness({ registry });
  const res = await pollOnce(h.deps);

  assert.equal(res.dueCount, 1);
  assert.equal(res.settled.length, 0);
  assert.equal(res.skipped.length, 1);
  assert.equal(res.skipped[0].reason, "foreign-payer");
  assert.equal(res.skipped[0].planId, "1");
  assert.equal(h.getPayCounter(), 0);
  assert.equal(h.client.calls.length, 0);
  assert.equal(registry.getPlan("1").paymentsDone, 0);
  assert.equal(h.events.filter((e) => e.event === "watch-skip" && e.reason === "foreign-payer").length, 1);
});

test("watch: kill switch blocks settlement without killing the watcher; clearing it resumes", async () => {
  const registry = makeRegistry();
  createPlan(registry, {
    sentence: "pay 5 USDC to setpaydemo.eth every week, 4 times",
    planId: "2",
    firstDueAt: NOW - 1000,
  });
  let kill = true;
  const h = harness({ registry, killSwitch: () => kill });
  const state = createWatchState();

  const blocked = await pollOnce(h.deps, state);
  assert.equal(blocked.killSwitch, true);
  assert.equal(blocked.settled.length, 0);
  assert.equal(blocked.skipped[0].reason, "kill-switch");
  assert.equal(h.getPayCounter(), 0);
  assert.equal(h.client.calls.length, 0);
  // The watcher is still alive and polling.
  assert.equal(h.events.filter((e) => e.event === "watch-poll-complete").length, 1);

  kill = false;
  const resumed = await pollOnce(h.deps, state);
  assert.equal(resumed.killSwitch, false);
  assert.equal(resumed.settled.length, 1);
  assert.equal(h.getPayCounter(), 1);
  assert.equal(registry.getPlan("2").paymentsDone, 1);
});

test("watch: double-poll does not double-pay (sequential and concurrent)", async () => {
  const registry = makeRegistry();
  createPlan(registry, {
    sentence: "pay 5 USDC to setpaydemo.eth every week, 4 times",
    planId: "2",
    firstDueAt: NOW - 1000,
  });
  const h = harness({ registry, payDelayMs: 30 });
  const state = createWatchState();

  // Concurrent polls over the same instalment: in-flight dedup lets one run.
  const [a, b] = await Promise.all([pollOnce(h.deps, state), pollOnce(h.deps, state)]);
  assert.equal(a.settled.length + b.settled.length, 1);
  assert.equal(h.getPayCounter(), 1);
  const inFlightSkips = [...a.skipped, ...b.skipped].filter((s) => s.reason === "in-flight");
  assert.equal(inFlightSkips.length, 1);

  // Sequential re-poll: instalment 0 is settled, instalment 1 is not due.
  const again = await pollOnce(h.deps, state);
  assert.equal(again.settled.length, 0);
  assert.equal(h.getPayCounter(), 1);
  assert.equal(registry.getPlan("2").paymentsDone, 1);
  assert.equal(h.chain.order.filter((o) => Array.isArray(o) && o[0] === "broadcast-swap").length, 1);
});

test("watch: guardrail refusal is logged as GUARDRAIL_REFUSED and the instalment stays retryable", async () => {
  const registry = makeRegistry();
  createPlan(registry, {
    sentence: "pay 5 USDC to setpaydemo.eth every week, 4 times",
    planId: "2",
    firstDueAt: NOW - 1000,
  });
  const h = harness({ registry, dailyCapUsdc: 4_000_000n }); // below one 5 USDC instalment
  const state = createWatchState();

  const refused = await pollOnce(h.deps, state);
  assert.equal(refused.settled.length, 0);
  assert.equal(refused.refused.length, 1);
  assert.equal(refused.refused[0].code, "DAILY_CAP");
  assert.equal(h.getPayCounter(), 0);
  assert.deepEqual(transitions(h.events, "2:0"), ["REQUESTED", "GUARDRAIL_REFUSED"]);
  // Refusal does not consume the instalment: registry still shows it due.
  assert.equal(registry.getPlan("2").paymentsDone, 0);
  assert.equal(registry.dueInstalments(NOW).length, 1);

  // Raise the cap: the next poll retries the same instalment and settles it.
  h.deps.guardrails = { dailyCapUsdc: 100_000_000n, killSwitch: false };
  const settled = await pollOnce(h.deps, state);
  assert.equal(settled.settled.length, 1);
  assert.equal(h.getPayCounter(), 1);
  assert.deepEqual(transitions(h.events, "2:0"), [
    "REQUESTED",
    "GUARDRAIL_REFUSED",
    "REQUESTED",
    "GUARDRAIL_PASSED",
    "EXECUTING",
    "COMPLETED",
  ]);
});

test("watch: paused plan does not settle; mixed poll settles only the agent-payer due plan", async () => {
  const registry = makeRegistry();
  createPlan(registry, {
    sentence: "pay 5 USDC to setpaydemo.eth every week, 4 times",
    planId: "2",
    firstDueAt: NOW - 1000,
  });
  createPlan(registry, {
    sentence: "pay 7 USDC to setpaydemo.eth every week, 2 times",
    planId: "3",
    firstDueAt: NOW - 1000,
  });
  createPlan(registry, {
    sentence: "pay 9 USDC to setpaydemo.eth every week, 2 times",
    payer: OLD_PAYER,
    planId: "1",
    firstDueAt: NOW - 1000,
  });
  registry.pausePlan("3");

  const h = harness({ registry });
  const res = await pollOnce(h.deps);
  assert.equal(res.settled.length, 1);
  assert.equal(res.settled[0].planId, "2");
  assert.equal(res.skipped.filter((s) => s.reason === "foreign-payer").length, 1);
  assert.equal(h.getPayCounter(), 1);
  assert.equal(registry.getPlan("3").paymentsDone, 0);
  assert.equal(registry.getPlan("1").paymentsDone, 0);
});

test("watch: runWatch polls the requested iterations and settles at most once per instalment", async () => {
  const registry = makeRegistry();
  createPlan(registry, {
    sentence: "pay 5 USDC to setpaydemo.eth every week, 1 times",
    planId: "2",
    firstDueAt: NOW - 1000,
  });
  const h = harness({ registry });
  const results = await runWatch(h.deps, { iterations: 3, intervalMs: 1, sleep: async () => {} });
  assert.equal(results.length, 3);
  assert.equal(results.flatMap((r) => r.settled).length, 1);
  assert.equal(h.getPayCounter(), 1);
  assert.equal(registry.getPlan("2").status, "completed");
});

test("watch: persistent stores survive a watcher restart without double-paying", async () => {
  const dir = mkdtempSync(join(tmpdir(), "setpay-watch-"));
  try {
    const plansPath = join(dir, "state.json");
    const settlementsPath = join(dir, "settlements.json");

    const registry1 = makeRegistry(new FilePlanStore(plansPath));
    createPlan(registry1, {
      sentence: "pay 5 USDC to setpaydemo.eth every week, 4 times",
      planId: "2",
      firstDueAt: NOW - 1000,
    });
    const h1 = harness({ registry: registry1 });
    h1.deps.store = new FileSettlementStore(settlementsPath);
    const first = await pollOnce(h1.deps);
    assert.equal(first.settled.length, 1);
    assert.equal(h1.getPayCounter(), 1);

    // Restart: fresh registry + settlement store over the same files.
    const registry2 = makeRegistry(new FilePlanStore(plansPath));
    assert.equal(registry2.getPlan("2").paymentsDone, 1);
    const h2 = harness({ registry: registry2 });
    h2.deps.store = new FileSettlementStore(settlementsPath);
    const second = await pollOnce(h2.deps);
    assert.equal(second.settled.length, 0); // instalment 1 not due yet
    assert.equal(h2.getPayCounter(), 0);

    // The persisted settlement record round-trips with bigint fields intact.
    const record = h2.deps.store.get("2:0");
    assert.equal(record.status, "COMPLETED");
    assert.equal(record.amountUsdc, 5_000_000n);
    assert.equal(record.swapAmountOutUsdc, 748_000_000n);
    assert.equal(record.payeeBalanceBeforeUsdc, 15_000_000n);
    assert.match(record.resultHash, /^0x[0-9a-f]{64}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
