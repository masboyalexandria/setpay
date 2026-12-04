import { test } from "node:test";
import assert from "node:assert/strict";
import {
  executeDueInstalment,
  reconcileSettlement,
  assertQuoteForInstalment,
  executorPlanFromLocal,
  InMemorySettlementStore,
  GuardrailRejection,
  SettlementReconcileError,
} from "../dist/settle.js";
import { PlanRegistry, InMemoryPlanStore, approveCeiling } from "../dist/plans.js";
import { parseIntent } from "../dist/parser.js";
import { SEPOLIA_UNIVERSAL_ROUTER_2_1_2 } from "../dist/uniswap.js";

const WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
const USDC = "0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8";
const AGENT = "0xDa73D520b61D41629ae133F4cf0C1d563eD85123";
const PAYEE = "0x278808062B12017Ed6418AD1D608Ff842031120b";
const STRANGER = "0x2222222222222222222222222222222222222222";
const NOW = 1_800_000_000_000;
const AMOUNT_IN = 2_000_000_000_000n;
const PAYHASH1 = `0x${"0".repeat(63)}1`;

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

function makePlan(overrides = {}) {
  return {
    planId: "2",
    payer: AGENT,
    payee: PAYEE,
    payeeName: "setpaydemo.eth",
    amountUsdc: 5_000_000n,
    payments: 4,
    paymentsDone: 0,
    tokenIn: WETH,
    amountInPerInstalment: AMOUNT_IN,
    status: "active",
    ceilingUsdc: 20_000_000n,
    nextDueAt: NOW - 1000,
    ...overrides,
  };
}

function fakeUniswap({ routing = "CLASSIC", priceImpact = 0.61, outputAmount = "748000000", permit = permitData, quoteOverrides = {} } = {}) {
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
        routing,
        quote: {
          output: { amount: outputAmount, token: USDC },
          input: { amount: AMOUNT_IN.toString() },
          swapper: AGENT,
          priceImpact,
          ...quoteOverrides,
        },
        permitData: permit,
        fetchedAt: NOW,
      };
    },
    async swap(args) {
      calls.push(["swap", args]);
      return { to: SEPOLIA_UNIVERSAL_ROUTER_2_1_2, data: "0x3593564cdeadbeef", value: "0x0" };
    },
  };
}

function fakeChain({ simFails = false } = {}) {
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
        if (simFails) throw new Error("execution reverted");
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

function harness(opts = {}) {
  const client = fakeUniswap(opts.uniswap);
  const chain = fakeChain(opts.chain);
  const calls = [];
  let payeeBalance = opts.payeeBalance ?? 10_000_000n;
  const state = {
    transferBehavior: opts.transferBehavior ?? "ok", // ok | ambiguous-landed | ambiguous-lost | reverted
    payHashCounter: 0,
  };
  const args = {
    plan: makePlan(opts.plan),
    guardrails: { dailyCapUsdc: 100_000_000n, killSwitch: false, maxPriceImpactPercent: 5 },
    ledger: { spentTodayUsdc: 0n, paidUnderPlanUsdc: 0n },
    now: () => NOW,
    resolveEns: opts.resolveEns ?? (async () => ({ address: PAYEE, via: "ensv2" })),
    uniswap: { client, ...chain },
    simulatePay: async (to, amount) => {
      calls.push(["simulate-pay", to, amount]);
      if (opts.paySimFails) throw new Error("transfer would revert");
    },
    transferUsdc: async (to, amount) => {
      calls.push(["pay", to, amount]);
      state.payHashCounter++;
      const hash = `0x${state.payHashCounter.toString(16).padStart(64, "0")}`;
      if (state.transferBehavior === "ok") {
        payeeBalance += amount;
        return hash;
      }
      if (state.transferBehavior === "ambiguous-landed") {
        payeeBalance += amount; // tx landed, RPC response lost
        const err = new Error("RPC timeout waiting for receipt");
        err.txHash = hash;
        throw err;
      }
      if (state.transferBehavior === "ambiguous-lost") {
        throw new Error("network error before broadcast"); // never landed, no hash
      }
      if (state.transferBehavior === "reverted") {
        const err = new Error("transfer reverted");
        err.txHash = hash;
        throw err;
      }
      return hash;
    },
    getReceipt: async (hash) => {
      calls.push(["receipt", hash]);
      if (state.transferBehavior === "reverted") return { status: "reverted" };
      if (state.transferBehavior === "ambiguous-landed") return { status: "success" };
      return { status: "success" };
    },
    getPayeeUsdcBalance: async () => payeeBalance,
    store: opts.store ?? new InMemorySettlementStore(),
    registry: opts.registry,
    refreshState: opts.refreshState,
    log: (e) => calls.push(["log", e.event, e.code]),
  };
  return { args, client, chain, calls, state, getPayeeBalance: () => payeeBalance };
}

test("executor happy path: ENS -> guardrails -> quote assertions -> swap -> pay simulation -> pay -> recorded", async () => {
  const h = harness();
  const res = await executeDueInstalment(h.args);
  assert.equal(res.swapTxHash, "0xswaphash");
  assert.equal(res.payTxHash, PAYHASH1);
  assert.equal(res.amountPaidUsdc, 5_000_000n);
  assert.equal(res.paymentsDone, 1);
  assert.equal(res.resolvedPayee, PAYEE);
  assert.equal(res.resolvedVia, "ensv2");
  assert.equal(res.routing, "CLASSIC");
  assert.equal(res.priceImpact, 0.61);
  assert.match(res.record.resultHash, /^0x[0-9a-f]{64}$/);
  assert.equal(res.record.status, "COMPLETED");
  // Order: swap simulation before broadcast; pay simulation before pay.
  const seq = h.calls.map((c) => (Array.isArray(c) ? c[0] : c)).filter((x) => x !== "log" && x !== "receipt");
  assert.deepEqual(seq, ["simulate-pay", "pay"]);
  assert.deepEqual(h.chain.order, ["sign", "simulate-swap", ["broadcast-swap", SEPOLIA_UNIVERSAL_ROUTER_2_1_2]]);
  const record = h.args.store.get("2:0");
  assert.equal(record.status, "COMPLETED");
  assert.equal(record.swapTxHash, "0xswaphash");
});

test("executor is idempotent: a completed instalment replays without moving money", async () => {
  const h = harness();
  await executeDueInstalment(h.args);
  const second = await executeDueInstalment(h.args);
  assert.equal(second.idempotentReplay, true);
  assert.equal(second.payTxHash, PAYHASH1);
  assert.equal(h.state.payHashCounter, 1);
  assert.equal(h.chain.order.filter((o) => Array.isArray(o)).length, 1);
});

test("ENS resolution changed since approval: refuses to pay, no swap", async () => {
  const h = harness({ resolveEns: async () => ({ address: STRANGER, via: "ensv2" }) });
  await assert.rejects(executeDueInstalment(h.args), (e) => e instanceof GuardrailRejection && e.code === "PAYEE_RESOLUTION_CHANGED");
  assert.equal(h.client.calls.length, 0);
  assert.equal(h.calls.filter((c) => c[0] === "pay").length, 0);
});

test("ENS unresolvable: refuses to pay, no swap", async () => {
  const h = harness({
    resolveEns: async () => {
      throw new Error("ResolverNotFound");
    },
  });
  await assert.rejects(executeDueInstalment(h.args), (e) => e.code === "ENS_RESOLUTION_FAILED");
  assert.equal(h.client.calls.length, 0);
});

test("DUTCH routing rejects before /swap and before broadcast", async () => {
  const h = harness({ uniswap: { routing: "DUTCH_V3" } });
  await assert.rejects(executeDueInstalment(h.args), (e) => e.code === "ROUTING_REJECTED" && /UniswapX/.test(e.message));
  assert.equal(h.client.calls.some((c) => Array.isArray(c) && c[0] === "swap"), false);
  assert.equal(h.chain.order.length, 0);
  assert.equal(h.args.store.get("2:0").status, "FAILED");
});

test("price impact above the configured maximum rejects before broadcast", async () => {
  const h = harness({ uniswap: { priceImpact: 42 } });
  await assert.rejects(executeDueInstalment(h.args), (e) => e.code === "PRICE_IMPACT");
  assert.equal(h.client.calls.some((c) => Array.isArray(c) && c[0] === "swap"), false);
  assert.equal(h.chain.order.length, 0);
});

test("missing price impact rejects (no blind settlement on a thin pool)", async () => {
  const h = harness({ uniswap: { priceImpact: undefined, quoteOverrides: { priceImpact: undefined } } });
  // JSON-shaped quotes drop undefined; emulate by deleting the field.
  const origQuote = h.client.quote.bind(h.client);
  h.client.quote = async () => {
    const q = await origQuote();
    delete q.quote.priceImpact;
    return q;
  };
  await assert.rejects(executeDueInstalment(h.args), (e) => e.code === "PRICE_IMPACT");
});

test("quote output below the instalment rejects before broadcast (no wasted swap)", async () => {
  const h = harness({ uniswap: { outputAmount: "4000000" } });
  await assert.rejects(executeDueInstalment(h.args), (e) => e.code === "INSUFFICIENT_SWAP_OUTPUT");
  assert.equal(h.chain.order.length, 0);
});

test("Permit2 amount above the instalment ceiling rejects (approve a ceiling, pay per use)", async () => {
  const greedyPermit = structuredClone(permitData);
  greedyPermit.values.details.amount = (AMOUNT_IN * 10n).toString();
  const h = harness({ uniswap: { permit: greedyPermit } });
  await assert.rejects(executeDueInstalment(h.args), (e) => e.code === "PERMIT_CEILING");
  assert.equal(h.chain.order.length, 0);
});

test("Permit2 spender outside the router allowlist rejects", async () => {
  const roguePermit = structuredClone(permitData);
  roguePermit.values.spender = STRANGER;
  const h = harness({ uniswap: { permit: roguePermit } });
  await assert.rejects(executeDueInstalment(h.args), (e) => e.code === "PERMIT_CEILING");
});

test("plan cancelled between quote and broadcast: pre-broadcast re-check blocks the swap", async () => {
  let refreshCalls = 0;
  const h = harness({
    refreshState: async () => {
      refreshCalls++;
      return {
        plan: makePlan({ status: "cancelled" }),
        ledger: { spentTodayUsdc: 0n, paidUnderPlanUsdc: 0n },
      };
    },
  });
  await assert.rejects(executeDueInstalment(h.args), (e) => e.code === "PLAN_NOT_ACTIVE");
  assert.ok(refreshCalls >= 1);
  assert.equal(h.chain.order.length, 0); // nothing signed or broadcast
  assert.equal(h.client.calls.some((c) => Array.isArray(c) && c[0] === "swap"), false);
});

test("daily cap and ceiling reject in phase 1 before any quote", async () => {
  const h1 = harness();
  h1.args.ledger = { spentTodayUsdc: 98_000_000n, paidUnderPlanUsdc: 0n };
  await assert.rejects(executeDueInstalment(h1.args), (e) => e.code === "DAILY_CAP");
  assert.equal(h1.client.calls.length, 0);

  const h2 = harness({ plan: { ceilingUsdc: 4_000_000n } });
  await assert.rejects(executeDueInstalment(h2.args), (e) => e.code === "CEILING_EXCEEDED");
  assert.equal(h2.client.calls.length, 0);
});

test("requireDue rejects a not-yet-due instalment", async () => {
  const h = harness({ plan: { nextDueAt: NOW + 60_000 } });
  h.args.requireDue = true;
  await assert.rejects(executeDueInstalment(h.args), (e) => e.code === "NOT_DUE");
});

test("pay simulation failure blocks the pay broadcast", async () => {
  const h = harness({ paySimFails: true });
  await assert.rejects(executeDueInstalment(h.args), (e) => e.code === "SIMULATION_FAILED");
  assert.equal(h.calls.filter((c) => c[0] === "pay").length, 0);
  assert.equal(h.args.store.get("2:0").status, "FAILED");
});

test("ambiguous pay failure that landed: reconciles via receipt, pays exactly once", async () => {
  const h = harness({ transferBehavior: "ambiguous-landed" });
  const res = await executeDueInstalment(h.args);
  assert.equal(res.record.status, "COMPLETED");
  assert.equal(h.state.payHashCounter, 1); // no blind retry
  assert.equal(h.getPayeeBalance(), 15_000_000n);
});

test("ambiguous pay failure with unknown outcome: refuses blind retry, stays pending", async () => {
  const h = harness({ transferBehavior: "ambiguous-lost" });
  // No receipt source and balance evidence disabled -> outcome unknowable.
  h.args.getReceipt = undefined;
  h.args.getPayeeUsdcBalance = undefined;
  await assert.rejects(executeDueInstalment(h.args), (e) => e instanceof SettlementReconcileError);
  assert.equal(h.args.store.get("2:0").status, "PENDING_RECONCILE");
  // A second attempt still refuses to re-pay blind.
  await assert.rejects(executeDueInstalment(h.args), (e) => e instanceof SettlementReconcileError);
  assert.equal(h.state.payHashCounter, 1);
});

test("reverted pay: retry re-runs ONLY the pay leg, never the swap", async () => {
  const h = harness({ transferBehavior: "reverted" });
  await assert.rejects(executeDueInstalment(h.args), (e) => e instanceof SettlementReconcileError);
  assert.equal(h.args.store.get("2:0").status, "FAILED");
  assert.equal(h.args.store.get("2:0").payReverted, true);
  // Next attempt: pay leg succeeds; swap must not repeat.
  h.state.transferBehavior = "ok";
  const res = await executeDueInstalment(h.args);
  assert.equal(res.record.status, "COMPLETED");
  assert.equal(h.state.payHashCounter, 2);
  assert.equal(h.chain.order.filter((o) => Array.isArray(o) && o[0] === "broadcast-swap").length, 1);
  assert.equal(h.client.calls.filter((c) => c === "quote").length, 1);
});

test("reconcileSettlement: balance evidence completes a hash-less landed payment", async () => {
  const store = new InMemorySettlementStore();
  const record = {
    instalmentKey: "2:0",
    planId: "2",
    instalmentIndex: 0,
    status: "PENDING_RECONCILE",
    amountUsdc: 5_000_000n,
    payee: PAYEE,
    swapTxHash: "0xswaphash",
    payeeBalanceBeforeUsdc: 10_000_000n,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const out = await reconcileSettlement({
    record,
    getPayeeUsdcBalance: async () => 15_000_000n,
    store,
    now: () => NOW,
  });
  assert.equal(out.outcome, "completed");
  assert.equal(out.record.status, "COMPLETED");
  assert.match(out.record.resultHash, /^0x[0-9a-f]{64}$/);
});

test("executor records into the plan registry (paymentsDone advances, plan completes)", async () => {
  const registry = new PlanRegistry(new InMemoryPlanStore(), { now: () => NOW, idGen: () => "2" });
  const intent = parseIntent(`pay 5 USDC to setpaydemo.eth every week, 1 times`);
  const local = registry.createPlan({
    intent,
    resolvedPayee: PAYEE,
    payer: AGENT,
    ceiling: approveCeiling({ amountUsdc: 5_000_000n, payments: 1, tokenOut: USDC, spender: SEPOLIA_UNIVERSAL_ROUTER_2_1_2, approvedAt: NOW }),
    tokenIn: WETH,
    amountInPerInstalment: AMOUNT_IN,
    firstDueAt: NOW - 1000,
  });
  const h = harness({ registry });
  h.args.plan = executorPlanFromLocal(local);
  h.args.refreshState = async () => {
    const fresh = registry.getPlan("2");
    return {
      plan: executorPlanFromLocal(fresh),
      ledger: { spentTodayUsdc: registry.spentSince(NOW - 86400000), paidUnderPlanUsdc: fresh.spentUsdc },
    };
  };
  const res = await executeDueInstalment(h.args);
  assert.equal(res.paymentsDone, 1);
  const after = registry.getPlan("2");
  assert.equal(after.status, "completed");
  assert.equal(after.spentUsdc, 5_000_000n);
  assert.equal(after.instalments[0].payTxHash, PAYHASH1);
  assert.equal(after.instalments[0].swapTxHash, "0xswaphash");
});

test("assertQuoteForInstalment: WRAP routing is not a settlement routing", () => {
  assert.throws(
    () =>
      assertQuoteForInstalment(
        {
          routing: "WRAP",
          quote: { output: { amount: "748000000", token: USDC }, priceImpact: 0.1 },
          permitData: null,
          tokenIn: WETH,
          tokenOut: USDC,
          amountIn: AMOUNT_IN,
          swapper: AGENT,
          fetchedAt: NOW,
        },
        { amountUsdc: 5_000_000n, maxPriceImpactPercent: 5, routerAllowlist: [SEPOLIA_UNIVERSAL_ROUTER_2_1_2] },
      ),
    (e) => e.code === "ROUTING_REJECTED",
  );
});
