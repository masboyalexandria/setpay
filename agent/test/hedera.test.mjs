// Hedera leg tests: injected fakes only, no network. Covers the audit
// message content (completed + refused), failure isolation (a Hedera
// failure never blocks or reverses a Sepolia settlement), the HTS
// not-configured path, and HSS schedule request formation.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAuditMessage,
  createHederaAuditHook,
  scheduleInstalmentTrigger,
  transferReceiptToken,
  scheduleIdFromAddress,
  hederaConfigFromEnv,
  HSS_MIN_LEAD_SECONDS,
  HSS_MAX_WINDOW_SECONDS,
} from "../dist/hedera.js";
import {
  executeDueInstalment,
  InMemorySettlementStore,
  GuardrailRejection,
} from "../dist/settle.js";
import { SEPOLIA_UNIVERSAL_ROUTER_2_1_2 } from "../dist/uniswap.js";

const WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
const USDC = "0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8";
const AGENT = "0xDa73D520b61D41629ae133F4cf0C1d563eD85123";
const PAYEE = "0x278808062B12017Ed6418AD1D608Ff842031120b";
const NOW = 1_800_000_000_000;
const AMOUNT_IN = 2_000_000_000_000n;
const WRAP = "0x6daa4546c4087873f68e514425518d49d2876cfbaf2f7f26b06abac6004589d4";
const SWAP = "0xb6ce24dba91add8d2be3e44987eeb896221c46322f3b60a4fb81550c6deb2191";
const PAY = "0x76870cf593ea1e2f2ebd474efee15fc30e0f7354e7739105912f0791aea4578a";
const RESULT = "0x37c34392bb530f2c10eb4d0c48378b2230f6bda96b14c99bd60371d99bf7b4a5";

function completedInput(overrides = {}) {
  return {
    planId: "2",
    instalmentIndex: 0,
    outcome: "COMPLETED",
    amountUsdc: "5000000",
    payee: PAYEE,
    payeeName: "setpaydemo.eth",
    resolvedVia: "ensv2",
    routing: "CLASSIC",
    priceImpact: 1.92,
    wrapTxHash: WRAP,
    swapTxHash: SWAP,
    payTxHash: PAY,
    resultHash: RESULT,
    scheduleId: "0.0.11730884",
    payeeBalanceBeforeUsdc: "15000000",
    payeeBalanceAfterUsdc: "20000000",
    decidedAt: NOW,
    ...overrides,
  };
}

function fakeSdk({ publishFails = false, transferFails = false } = {}) {
  const calls = [];
  return {
    calls,
    async publishAudit(topicId, message) {
      calls.push(["publishAudit", topicId, message]);
      if (publishFails) throw new Error("HCS node unavailable");
      return { txId: "0.0.11716800@1800000000.000000001", sequenceNumber: "2" };
    },
    async transferReceiptToken(args) {
      calls.push(["transferReceiptToken", args]);
      if (transferFails) throw new Error("TOKEN_NOT_ASSOCIATED_TO_ACCOUNT");
      return { txId: "0.0.11716800@1800000001.000000002" };
    },
    async operatorBalanceHbar() {
      return 2.63;
    },
  };
}

function fakeEvm({ capacityAt = null, scheduleFails = false, balance = null } = {}) {
  const calls = [];
  const evm = {
    calls,
    async hasCapacity(expirySecond, gasLimit) {
      calls.push(["hasCapacity", expirySecond, gasLimit]);
      return capacityAt !== null && expirySecond >= capacityAt;
    },
    async scheduleInstalment(expirySecond, gasLimit) {
      calls.push(["scheduleInstalment", expirySecond, gasLimit]);
      if (scheduleFails) throw new Error("ScheduleFailed(7)");
      return {
        txHash: "0x4b35d26e168ff59a42b4eb206e38e588cd8b2c830e8aef2f9253488f2dfe5240",
        scheduleAddress: "0x0000000000000000000000000000000000b2fFC4",
        scheduleId: "0.0.11730884",
      };
    },
    async dueCount() {
      return 1n;
    },
    async lastDueAt() {
      return 1796399842n;
    },
  };
  if (balance !== null) evm.balanceHbar = async () => balance;
  return evm;
}

function hookDeps(sdk, overrides = {}) {
  return {
    evm: fakeEvm(),
    sdk,
    topicId: "0.0.11730908",
    operatorId: "0.0.11716800",
    payeeAccountId: "0.0.11730938",
    log: () => {},
    ...overrides,
  };
}

// --- Audit message content -------------------------------------------------

test("audit message (completed): carries plan, guardrail PASS, routing, price impact, all tx hashes, result hash, schedule ref", () => {
  const msg = JSON.parse(buildAuditMessage(completedInput()));
  assert.equal(msg.app, "SetPay Agent");
  assert.equal(msg.type, "INSTALMENT_DECISION");
  assert.equal(msg.plan.planId, "2");
  assert.equal(msg.plan.instalmentIndex, 0);
  assert.equal(msg.plan.amountUsdc, "5000000");
  assert.equal(msg.plan.payeeName, "setpaydemo.eth");
  assert.equal(msg.plan.payee, PAYEE);
  assert.equal(msg.plan.resolvedVia, "ensv2");
  assert.equal(msg.trigger.service, "HSS HIP-1215 scheduleCall");
  assert.equal(msg.trigger.hederaScheduleId, "0.0.11730884");
  assert.equal(msg.decision, "EXECUTE");
  assert.equal(msg.guardrails.outcome, "PASS");
  assert.equal(msg.settlement.chain, "Sepolia 11155111");
  assert.equal(msg.settlement.routing, "CLASSIC");
  assert.equal(msg.settlement.priceImpact, 1.92);
  assert.equal(msg.settlement.wrapTx, WRAP);
  assert.equal(msg.settlement.swapTx, SWAP);
  assert.equal(msg.settlement.payTx, PAY);
  assert.equal(msg.settlement.resultHash, RESULT);
  assert.equal(msg.settlement.payeeBalanceBeforeUsdc, "15000000");
  assert.equal(msg.settlement.payeeBalanceAfterUsdc, "20000000");
  assert.equal(msg.decidedAt, new Date(NOW).toISOString());
});

test("audit message (guardrail-refused): REFUSE with code + reason, no settlement evidence invented", () => {
  const msg = JSON.parse(
    buildAuditMessage(
      completedInput({
        outcome: "GUARDRAIL_REFUSED",
        guardrailCode: "DAILY_CAP",
        guardrailReason: "daily cap 100000000 would be breached (spent 98000000 + instalment 5000000) — rejected whole, not executed partially",
        routing: undefined,
        priceImpact: undefined,
        wrapTxHash: undefined,
        swapTxHash: undefined,
        payTxHash: undefined,
        resultHash: undefined,
        payeeBalanceAfterUsdc: undefined,
      }),
    ),
  );
  assert.equal(msg.decision, "REFUSE");
  assert.equal(msg.guardrails.outcome, "REFUSED");
  assert.equal(msg.guardrails.code, "DAILY_CAP");
  assert.match(msg.guardrails.reason, /rejected whole/);
  assert.equal(msg.settlement, null);
  assert.equal(msg.trigger.hederaScheduleId, "0.0.11730884");
});

test("audit message (post-swap refusal): keeps the landed swap hash as decision evidence", () => {
  const msg = JSON.parse(
    buildAuditMessage(
      completedInput({
        outcome: "GUARDRAIL_REFUSED",
        guardrailCode: "PLAN_NOT_ACTIVE",
        guardrailReason: "plan 2 is cancelled — only active plans settle",
        payTxHash: undefined,
        resultHash: undefined,
        payeeBalanceAfterUsdc: undefined,
      }),
    ),
  );
  assert.equal(msg.decision, "REFUSE");
  assert.equal(msg.guardrails.code, "PLAN_NOT_ACTIVE");
  assert.equal(msg.settlement.swapTx, SWAP);
  assert.equal(msg.settlement.payTx, null);
});

// --- Hook behaviour ----------------------------------------------------------

test("hook publishes the audit and records tx + sequence; receipt is honestly not-configured without a token", async () => {
  const sdk = fakeSdk();
  const hook = createHederaAuditHook(hookDeps(sdk));
  const record = await hook(completedInput());
  assert.equal(record.hcsTx, "0.0.11716800@1800000000.000000001");
  assert.equal(record.hcsSequence, "2");
  assert.equal(record.scheduleId, "0.0.11730884");
  assert.equal(record.receiptStatus, "not-configured");
  assert.equal(record.receiptTx, undefined);
  assert.deepEqual(record.errors, []);
  // The published message is the canonical audit message for this decision.
  const [, topicId, message] = sdk.calls.find((c) => c[0] === "publishAudit");
  assert.equal(topicId, "0.0.11730908");
  assert.equal(JSON.parse(message).settlement.payTx, PAY);
  // No token configured -> the SDK transfer is never attempted.
  assert.equal(sdk.calls.some((c) => c[0] === "transferReceiptToken"), false);
});

test("hook with a configured token transfers the SPRC receipt (5 USDC -> 500 units)", async () => {
  const sdk = fakeSdk();
  const hook = createHederaAuditHook(hookDeps(sdk, { receiptTokenId: "0.0.99999999" }));
  const record = await hook(completedInput());
  assert.equal(record.receiptStatus, "transferred");
  assert.equal(record.receiptTx, "0.0.11716800@1800000001.000000002");
  const [, args] = sdk.calls.find((c) => c[0] === "transferReceiptToken");
  assert.equal(args.tokenId, "0.0.99999999");
  assert.equal(args.fromAccountId, "0.0.11716800");
  assert.equal(args.toAccountId, "0.0.11730938");
  assert.equal(args.units, 500);
});

test("hook never throws: HCS failure is recorded in errors, receipt still attempted", async () => {
  const sdk = fakeSdk({ publishFails: true });
  const hook = createHederaAuditHook(hookDeps(sdk, { receiptTokenId: "0.0.99999999" }));
  const record = await hook(completedInput());
  assert.equal(record.hcsTx, undefined);
  assert.equal(record.hcsSequence, undefined);
  assert.equal(record.errors.length, 1);
  assert.match(record.errors[0], /HCS audit publish failed: HCS node unavailable/);
  assert.equal(record.receiptStatus, "transferred");
});

test("hook: refused decisions publish the audit but never attempt a receipt transfer", async () => {
  const sdk = fakeSdk();
  const hook = createHederaAuditHook(hookDeps(sdk, { receiptTokenId: "0.0.99999999" }));
  const record = await hook(
    completedInput({ outcome: "GUARDRAIL_REFUSED", guardrailCode: "DAILY_CAP", guardrailReason: "cap breached", payTxHash: undefined }),
  );
  assert.equal(record.hcsSequence, "2");
  assert.equal(record.receiptStatus, undefined);
  assert.equal(sdk.calls.some((c) => c[0] === "transferReceiptToken"), false);
  const msg = JSON.parse(sdk.calls.find((c) => c[0] === "publishAudit")[2]);
  assert.equal(msg.decision, "REFUSE");
  assert.equal(msg.guardrails.code, "DAILY_CAP");
});

// --- HTS not-configured path -------------------------------------------------

test("transferReceiptToken without a token id returns typed not-configured and touches no network", async () => {
  const sdk = fakeSdk();
  const result = await transferReceiptToken({
    sdk,
    tokenId: undefined,
    fromAccountId: "0.0.11716800",
    toAccountId: "0.0.11730938",
    amountUsdc: "5000000",
    memo: "receipt",
  });
  assert.equal(result.status, "not-configured");
  assert.match(result.reason, /no SPRC receipt token configured/);
  assert.match(result.reason, /receipt transfer skipped/);
  assert.equal(sdk.calls.length, 0);
});

test("transferReceiptToken failure is a typed failed result, never a throw", async () => {
  const sdk = fakeSdk({ transferFails: true });
  const result = await transferReceiptToken({
    sdk,
    tokenId: "0.0.99999999",
    fromAccountId: "0.0.11716800",
    toAccountId: "0.0.11730938",
    amountUsdc: "5000000",
    memo: "receipt",
  });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /TOKEN_NOT_ASSOCIATED_TO_ACCOUNT/);
});

// --- HSS schedule request formation ------------------------------------------

test("schedule: due-now plan schedules at now + minimum lead with the spike gas limit", async () => {
  const nowSecond = Math.floor(NOW / 1000);
  const evm = fakeEvm({ capacityAt: BigInt(nowSecond + HSS_MIN_LEAD_SECONDS) });
  const result = await scheduleInstalmentTrigger({ evm, dueAtMs: NOW, nowMs: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.expirySecond, nowSecond + HSS_MIN_LEAD_SECONDS);
  assert.equal(result.record.scheduleId, "0.0.11730884");
  assert.equal(result.record.scheduleExpirySecond, nowSecond + HSS_MIN_LEAD_SECONDS);
  assert.deepEqual(result.record.errors, []);
  const [, expiry, gas] = evm.calls.find((c) => c[0] === "scheduleInstalment");
  assert.equal(expiry, BigInt(nowSecond + HSS_MIN_LEAD_SECONDS));
  assert.equal(gas, 200_000n);
});

test("schedule: future due time schedules at the due second; capacity jitter moves forward a few seconds", async () => {
  const dueMs = NOW + 7 * 24 * 3600 * 1000; // weekly instalment
  const dueSecond = Math.floor(dueMs / 1000);
  const evm = fakeEvm({ capacityAt: BigInt(dueSecond + 4) }); // first seconds full
  const result = await scheduleInstalmentTrigger({ evm, dueAtMs: dueMs, nowMs: NOW });
  assert.equal(result.ok, true);
  assert.ok(result.expirySecond >= dueSecond + 4 && result.expirySecond <= dueSecond + 8);
  assert.ok(evm.calls.filter((c) => c[0] === "hasCapacity").length >= 2);
});

test("schedule: due time beyond the window bound is recorded honestly, no schedule attempted", async () => {
  const evm = fakeEvm({ capacityAt: 0n });
  const dueMs = NOW + (HSS_MAX_WINDOW_SECONDS + 3600) * 1000;
  const result = await scheduleInstalmentTrigger({ evm, dueAtMs: dueMs, nowMs: NOW });
  assert.equal(result.ok, false);
  assert.match(result.record.errors[0], /beyond the HSS scheduling window/);
  assert.equal(evm.calls.length, 0);
});

test("schedule: no capacity in the probe budget is recorded, never thrown", async () => {
  const evm = fakeEvm({ capacityAt: null });
  const result = await scheduleInstalmentTrigger({ evm, dueAtMs: NOW + 3600_000, nowMs: NOW });
  assert.equal(result.ok, false);
  assert.match(result.record.errors[0], /no HSS schedule capacity/);
  assert.equal(evm.calls.some((c) => c[0] === "scheduleInstalment"), false);
});

test("schedule: contract failure is recorded in errors, never thrown", async () => {
  const nowSecond = Math.floor(NOW / 1000);
  const evm = fakeEvm({ capacityAt: BigInt(nowSecond), scheduleFails: true });
  const result = await scheduleInstalmentTrigger({ evm, dueAtMs: NOW + 3600_000, nowMs: NOW });
  assert.equal(result.ok, false);
  assert.match(result.record.errors[0], /HSS schedule failed: ScheduleFailed\(7\)/);
});

test("schedule: balance preflight blocks a doomed send below the measured minimum, recording the top-up blocker", async () => {
  const evm = fakeEvm({ capacityAt: 0n, balance: 2.6124 }); // live 5 Dec state
  const result = await scheduleInstalmentTrigger({ evm, dueAtMs: NOW + 120_000, nowMs: NOW });
  assert.equal(result.ok, false);
  assert.match(result.record.errors[0], /below the schedule-create minimum 3\.1 HBAR/);
  assert.match(result.record.errors[0], /faucet top-up required/);
  assert.equal(evm.calls.length, 0); // no capacity probe, no send attempted
});

test("schedule: balance preflight passes at/above the minimum and scheduling proceeds", async () => {
  const nowSecond = Math.floor(NOW / 1000);
  const evm = fakeEvm({ capacityAt: BigInt(nowSecond), balance: 12.61 }); // after a 10 HBAR top-up
  const result = await scheduleInstalmentTrigger({ evm, dueAtMs: NOW + 120_000, nowMs: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.record.scheduleId, "0.0.11730884");
});

test("scheduleIdFromAddress derives the 0.0.N id from the long-zero address", () => {
  assert.equal(scheduleIdFromAddress("0x0000000000000000000000000000000000b2fFC4"), "0.0.11730884");
});

test("hederaConfigFromEnv: disabled by default, SETPAY_HEDERA=1 enables, SPRC token defaults on, empty env disables", () => {
  assert.equal(hederaConfigFromEnv({}).enabled, false);
  assert.equal(hederaConfigFromEnv({}).receiptTokenId, "0.0.11732424");
  assert.equal(hederaConfigFromEnv({ HEDERA_RECEIPT_TOKEN_ID: "" }).receiptTokenId, undefined);
  const on = hederaConfigFromEnv({ SETPAY_HEDERA: "1", HEDERA_RECEIPT_TOKEN_ID: "0.0.99999999" });
  assert.equal(on.enabled, true);
  assert.equal(on.receiptTokenId, "0.0.99999999");
  assert.equal(on.topicId, "0.0.11730908");
});

// --- Executor integration: failure isolation ---------------------------------

const permitData = {
  domain: { name: "Permit2", chainId: 11155111, verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3" },
  types: { PermitSingle: [{ name: "spender", type: "address" }] },
  values: {
    details: { token: WETH, amount: AMOUNT_IN.toString(), expiration: "1796319041", nonce: "0" },
    spender: SEPOLIA_UNIVERSAL_ROUTER_2_1_2,
    sigDeadline: "1796319041",
  },
};

function executorHarness({ hook, ledger } = {}) {
  let payeeBalance = 15_000_000n;
  const client = {
    async checkApproval() {
      return { approval: null, cancel: null };
    },
    async quote() {
      return {
        routing: "CLASSIC",
        quote: {
          output: { amount: "39326385", token: USDC },
          input: { amount: AMOUNT_IN.toString() },
          swapper: AGENT,
          priceImpact: 1.92,
        },
        permitData,
        fetchedAt: NOW,
      };
    },
    async swap() {
      return { to: SEPOLIA_UNIVERSAL_ROUTER_2_1_2, data: "0x3593564cdeadbeef", value: "0x0" };
    },
  };
  const chain = {
    account: { address: AGENT, signTypedData: async () => "0xsig" },
    publicClient: {
      call: async () => {},
      waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 7n }),
    },
    walletClient: { sendTransaction: async () => SWAP },
  };
  return {
    plan: {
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
    },
    guardrails: { dailyCapUsdc: 100_000_000n, killSwitch: false, maxPriceImpactPercent: 5 },
    ledger: ledger ?? { spentTodayUsdc: 0n, paidUnderPlanUsdc: 0n },
    now: () => NOW,
    resolveEns: async () => ({ address: PAYEE, via: "ensv2" }),
    uniswap: { client, ...chain },
    simulatePay: async () => {},
    transferUsdc: async (to, amount) => {
      payeeBalance += amount;
      return PAY;
    },
    getReceipt: async () => ({ status: "success" }),
    getPayeeUsdcBalance: async () => payeeBalance,
    store: new InMemorySettlementStore(),
    wrapTxHash: WRAP,
    hederaScheduleId: "0.0.11730884",
    hederaAudit: hook,
    log: () => {},
  };
}

test("executor: completed settlement publishes the HCS audit with wrap/swap/pay hashes + schedule ref", async () => {
  const sdk = fakeSdk();
  const args = executorHarness({ hook: createHederaAuditHook(hookDeps(sdk)) });
  const res = await executeDueInstalment(args);
  assert.equal(res.record.status, "COMPLETED");
  assert.equal(res.record.hedera.hcsSequence, "2");
  assert.equal(res.record.hedera.receiptStatus, "not-configured");
  assert.deepEqual(res.record.hedera.errors, []);
  const msg = JSON.parse(sdk.calls.find((c) => c[0] === "publishAudit")[2]);
  assert.equal(msg.decision, "EXECUTE");
  assert.equal(msg.settlement.wrapTx, WRAP);
  assert.equal(msg.settlement.swapTx, SWAP);
  assert.equal(msg.settlement.payTx, PAY);
  assert.equal(msg.settlement.routing, "CLASSIC");
  assert.equal(msg.settlement.priceImpact, 1.92);
  assert.match(msg.settlement.resultHash, /^0x[0-9a-f]{64}$/);
  assert.equal(msg.settlement.payeeBalanceBeforeUsdc, "15000000");
  assert.equal(msg.settlement.payeeBalanceAfterUsdc, "20000000");
  assert.equal(msg.trigger.hederaScheduleId, "0.0.11730884");
  // Persisted on the store record, not just the return value.
  assert.equal(args.store.get("2:0").hedera.hcsSequence, "2");
});

test("executor: Hedera throws -> settlement still completes, error recorded on the record", async () => {
  const throwingHook = async () => {
    throw new Error("mirror node unreachable");
  };
  const args = executorHarness({ hook: throwingHook });
  const res = await executeDueInstalment(args);
  assert.equal(res.record.status, "COMPLETED");
  assert.equal(res.payTxHash, PAY);
  assert.equal(res.record.hedera.hcsSequence, undefined);
  assert.equal(res.record.hedera.errors.length, 1);
  assert.match(res.record.hedera.errors[0], /mirror node unreachable/);
  assert.equal(args.store.get("2:0").status, "COMPLETED");
});

test("executor: HCS publish failure inside the real hook still completes the settlement", async () => {
  const sdk = fakeSdk({ publishFails: true });
  const args = executorHarness({ hook: createHederaAuditHook(hookDeps(sdk)) });
  const res = await executeDueInstalment(args);
  assert.equal(res.record.status, "COMPLETED");
  assert.match(res.record.hedera.errors[0], /HCS audit publish failed/);
});

test("executor: guardrail refusal publishes a REFUSE audit and still throws the rejection", async () => {
  const sdk = fakeSdk();
  const args = executorHarness({
    hook: createHederaAuditHook(hookDeps(sdk)),
    ledger: { spentTodayUsdc: 98_000_000n, paidUnderPlanUsdc: 0n },
  });
  await assert.rejects(executeDueInstalment(args), (e) => e instanceof GuardrailRejection && e.code === "DAILY_CAP");
  const record = args.store.get("2:0");
  assert.equal(record.status, "GUARDRAIL_REFUSED");
  assert.equal(record.hedera.hcsSequence, "2");
  const msg = JSON.parse(sdk.calls.find((c) => c[0] === "publishAudit")[2]);
  assert.equal(msg.decision, "REFUSE");
  assert.equal(msg.guardrails.code, "DAILY_CAP");
  assert.equal(msg.settlement, null);
});

test("executor: idempotent replay backfills a missing audit exactly once", async () => {
  const sdk = fakeSdk();
  const hook = createHederaAuditHook(hookDeps(sdk));
  const args = executorHarness({ hook: undefined }); // first run: leg disabled
  await executeDueInstalment(args);
  assert.equal(sdk.calls.length, 0);
  args.hederaAudit = hook; // leg enabled later: replay backfills the audit
  const replay = await executeDueInstalment(args);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.record.hedera.hcsSequence, "2");
  const again = await executeDueInstalment(args);
  assert.equal(again.idempotentReplay, true);
  assert.equal(sdk.calls.filter((c) => c[0] === "publishAudit").length, 1); // not republished
});
