// SetPay Agent — instalment settlement: guardrails + full executor.
//
// Guardrails (BUILD-SPEC §2.5 + §9.1, adopted from the BuidlGuidl x402
// workshop pattern: an agent wallet whose limits block bad payments):
// 1. Per-instalment cap: an instalment never exceeds plan.amount.
// 2. Per-plan cap: cumulative paid never exceeds plan.amount * plan.payments.
// 3. Approved ceiling ("approve a ceiling, pay per use", §9.2): cumulative
//    paid never exceeds the ceiling the subscriber approved, and every
//    Permit2 signature is capped at the instalment's exact input.
// 4. Daily cap: total settled by the agent wallet in 24h never exceeds the
//    configured ceiling; an instalment that would breach it is rejected
//    whole, never executed partially.
// 5. Payee allowlist: USDC proceeds go only to the active plan's approved
//    payee. ENS names are re-resolved at settlement; if resolution no
//    longer matches the approved address, settlement refuses to pay.
// 6. Quote assertions before broadcast (§11.2 + §12.1.2-3): routing must
//    be CLASSIC for settlement (DUTCH/UniswapX rejected explicitly on
//    testnet), price impact must be present and within the configured
//    maximum, and the quote must match the plan (tokens, amounts, swapper,
//    Permit2 spender/amount). Guardrails are checked at quote time AND
//    re-checked against fresh plan state before broadcast and before pay.
// 7. Kill switch: settlement can be halted without stopping the watcher.
//
// Executor (executeDueInstalment): resolve ENS -> guardrails -> Uniswap
// swap (approval -> quote -> assertions -> Permit2 -> /swap -> eth_call
// simulation -> broadcast, all inside executeSwapViaApi) -> simulate the
// USDC transfer -> pay -> record the result with both tx hashes and a
// result hash. Every instalment is keyed (planId:index) and recorded
// BEFORE money moves, so a failure mid-flight is reconciled, never
// blind-retried: reconcile-before-retry checks the pay tx receipt and the
// payee balance before any second payment attempt, and a retry after a
// reverted pay re-runs ONLY the pay leg (the swap is never repeated).
// Every rejection emits a structured log event (reason, planId, amount,
// destination) so a blocked payment is as filmable/auditable as a settled
// one. The parser only produces intent; guardrails here are the last word
// before any signature.
//
// Settlement lifecycle (every transition is persisted + logged as a
// `settlement-transition` event, so the watch loop's audit trail reads
// REQUESTED -> GUARDRAIL_PASSED | GUARDRAIL_REFUSED -> EXECUTING ->
// COMPLETED | FAILED, with PENDING_RECONCILE whenever a pay outcome is
// ambiguous and must be reconciled before any retry):
//   REQUESTED          attempt started, record persisted before any check
//   GUARDRAIL_PASSED   ENS re-resolution + phase-1 guardrails passed
//   GUARDRAIL_REFUSED  ENS/guardrail refusal — no quote, no signature,
//                      no broadcast; the instalment stays retryable
//   EXECUTING          swap landed (or pay-only retry), pay leg in flight
//   COMPLETED          pay landed, result hash recorded
//   FAILED             swap/pay failed in a known way — retryable
//   PENDING_RECONCILE  pay outcome unknown — reconcile, never blind-retry

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { keccak256, toHex } from "viem";

import {
  assertExecutableRouting,
  executeSwapViaApi,
  RoutingRejection,
  SEPOLIA_TOKENS,
  SEPOLIA_UNIVERSAL_ROUTER_2_1_2,
  type ExecuteSwapResult,
  type UniswapClient,
} from "./uniswap.js";
import type { LocalPlan, PlanStatus } from "./plans.js";
import {
  mergeHederaRecord,
  type HederaAuditHook,
  type HederaAuditInput,
  type HederaRecord,
} from "./hedera.js";

export interface PlanTerms {
  planId: string;
  /** The only address this plan may pay. */
  payee: string;
  /** USDC (6dp) the payee receives per instalment — also the per-instalment cap. */
  amountUsdc: bigint;
  /** Total instalments in the plan. */
  payments: number;
  /** Instalments already settled. */
  paymentsDone: number;
  /** Funding token the agent swaps from (e.g. WETH Sepolia). */
  tokenIn: string;
  /** Funding-token amount swapped per instalment. */
  amountInPerInstalment: bigint;
}

export interface GuardrailConfig {
  /** Max USDC (6dp) the agent wallet may settle per 24h window. */
  dailyCapUsdc: bigint;
  killSwitch: boolean;
  /** Max acceptable Uniswap quote price impact (percent units as returned). Default 5. */
  maxPriceImpactPercent?: number;
  /** Routers a swap/Permit2 spender may target. Default Universal Router 2.1.2 Sepolia. */
  routerAllowlist?: string[];
  /** Token the payee receives. Default USDC Sepolia. */
  tokenOutUsdc?: string;
}

export interface SettlementLedger {
  /** USDC settled in the current 24h window. */
  spentTodayUsdc: bigint;
  /** Cumulative USDC paid under this plan so far. */
  paidUnderPlanUsdc: bigint;
}

export type GuardrailCode =
  | "KILL_SWITCH"
  | "PLAN_COMPLETE"
  | "PLAN_NOT_ACTIVE"
  | "NOT_DUE"
  | "INSTALMENT_CAP"
  | "PLAN_CAP"
  | "CEILING_EXCEEDED"
  | "DAILY_CAP"
  | "PAYEE_NOT_ALLOWLISTED"
  | "PAYEE_RESOLUTION_CHANGED"
  | "ENS_RESOLUTION_FAILED"
  | "INSUFFICIENT_SWAP_OUTPUT"
  | "PRICE_IMPACT"
  | "QUOTE_MISMATCH"
  | "PERMIT_CEILING"
  | "ROUTING_REJECTED"
  | "SIMULATION_FAILED"
  | "RECONCILE_REQUIRED";

export class GuardrailRejection extends Error {
  code: GuardrailCode;
  constructor(code: GuardrailCode, message: string) {
    super(message);
    this.name = "GuardrailRejection";
    this.code = code;
  }
}

export interface SwapExecution {
  swapTxHash: string;
  /** USDC (6dp) received from the swap. */
  amountOutUsdc: bigint;
  routing: string;
}

export interface SettleResult {
  swapTxHash: string;
  payTxHash: string;
  amountPaidUsdc: bigint;
  ledger: SettlementLedger;
  paymentsDone: number;
}

export interface SettleArgs {
  plan: PlanTerms;
  guardrails: GuardrailConfig;
  ledger: SettlementLedger;
  /** USDC amount requested for this instalment; defaults to plan.amountUsdc. */
  requestedAmountUsdc?: bigint;
  /** Destination override attempt; must equal plan.payee or settlement is rejected. */
  payTo?: string;
  /** Executes the funding-token -> USDC swap (real: executeSwapViaApi). */
  executeSwap: (amountIn: bigint) => Promise<SwapExecution>;
  /** Transfers USDC to the payee (real: ERC-20 transfer from the agent wallet). */
  transferUsdc: (to: string, amountUsdc: bigint) => Promise<string>;
  log?: (event: Record<string, unknown>) => void;
}

interface GuardrailPlanView {
  planId: string;
  payee: string;
  amountUsdc: bigint;
  payments: number;
  paymentsDone: number;
  status?: PlanStatus;
  ceilingUsdc?: bigint;
  nextDueAt?: number | null;
}

/** Run every pre-broadcast guardrail. Throws GuardrailRejection on the first failure. */
function assertGuardrails(args: {
  plan: GuardrailPlanView;
  guardrails: GuardrailConfig;
  ledger: SettlementLedger;
  amount: bigint;
  payTo: string;
  nowMs?: number;
  requireDue?: boolean;
  log: (event: Record<string, unknown>) => void;
  phase: string;
}): void {
  const { plan, guardrails, ledger, amount, payTo, log } = args;
  const reject = (code: GuardrailCode, message: string): never => {
    log({
      event: "guardrail-rejection",
      code,
      phase: args.phase,
      planId: plan.planId,
      amountUsdc: amount.toString(),
      payee: payTo,
      reason: message,
    });
    throw new GuardrailRejection(code, message);
  };

  if (guardrails.killSwitch) reject("KILL_SWITCH", "settlement kill switch is on — instalment not executed");
  if (plan.status !== undefined && plan.status !== "active") {
    reject("PLAN_NOT_ACTIVE", `plan ${plan.planId} is ${plan.status} — only active plans settle`);
  }
  if (plan.paymentsDone >= plan.payments) {
    reject("PLAN_COMPLETE", `plan ${plan.planId} already settled ${plan.paymentsDone}/${plan.payments} instalments`);
  }
  if (args.requireDue && plan.nextDueAt != null && args.nowMs !== undefined && plan.nextDueAt > args.nowMs) {
    reject("NOT_DUE", `plan ${plan.planId} next instalment is due at ${plan.nextDueAt}, now ${args.nowMs}`);
  }
  if (amount <= 0n) reject("INSTALMENT_CAP", `instalment amount ${amount} is not positive`);
  if (amount > plan.amountUsdc) {
    reject("INSTALMENT_CAP", `instalment ${amount} exceeds per-instalment cap ${plan.amountUsdc} (plan.amount)`);
  }
  const planCap = plan.amountUsdc * BigInt(plan.payments);
  if (ledger.paidUnderPlanUsdc + amount > planCap) {
    reject("PLAN_CAP", `cumulative ${ledger.paidUnderPlanUsdc + amount} would exceed plan cap ${planCap}`);
  }
  if (plan.ceilingUsdc !== undefined && ledger.paidUnderPlanUsdc + amount > plan.ceilingUsdc) {
    reject(
      "CEILING_EXCEEDED",
      `cumulative ${ledger.paidUnderPlanUsdc + amount} would exceed the subscriber-approved ceiling ${plan.ceilingUsdc} — approve a ceiling, pay per use: the agent never pays above it`,
    );
  }
  if (ledger.spentTodayUsdc + amount > guardrails.dailyCapUsdc) {
    reject(
      "DAILY_CAP",
      `daily cap ${guardrails.dailyCapUsdc} would be breached (spent ${ledger.spentTodayUsdc} + instalment ${amount}) — rejected whole, not executed partially`,
    );
  }
  if (payTo.toLowerCase() !== plan.payee.toLowerCase()) {
    reject("PAYEE_NOT_ALLOWLISTED", `payee ${payTo} is not the active plan payee ${plan.payee} — refusing to pay`);
  }
  log({ event: "guardrails-passed", phase: args.phase, planId: plan.planId, amountUsdc: amount.toString(), payee: payTo });
}

/**
 * Settle one due instalment: guardrails -> swap -> pay the plan amount.
 * Swap output above the instalment stays in the agent escrow for later
 * instalments; output below the instalment rejects (never a partial pay).
 * (Kept for the CLI guardrail demo; executeDueInstalment is the full
 * executor with ENS, quote assertions, simulation, and reconciliation.)
 */
export async function settleInstalment(args: SettleArgs): Promise<SettleResult> {
  const { plan, guardrails, ledger } = args;
  const log = args.log ?? (() => {});
  const amount = args.requestedAmountUsdc ?? plan.amountUsdc;
  const payTo = args.payTo ?? plan.payee;

  assertGuardrails({ plan, guardrails, ledger, amount, payTo, log, phase: "pre-swap" });

  const swap = await args.executeSwap(plan.amountInPerInstalment);
  log({ event: "swap-settled", planId: plan.planId, swapTxHash: swap.swapTxHash, amountOutUsdc: swap.amountOutUsdc.toString(), routing: swap.routing });

  if (swap.amountOutUsdc < amount) {
    log({
      event: "guardrail-rejection",
      code: "INSUFFICIENT_SWAP_OUTPUT",
      planId: plan.planId,
      amountUsdc: amount.toString(),
      payee: payTo,
      reason: `swap output ${swap.amountOutUsdc} below instalment ${amount}`,
    });
    throw new GuardrailRejection(
      "INSUFFICIENT_SWAP_OUTPUT",
      `swap output ${swap.amountOutUsdc} USDC is below instalment ${amount} — refusing a partial payment`,
    );
  }

  const payTxHash = await args.transferUsdc(payTo, amount);
  const nextLedger: SettlementLedger = {
    spentTodayUsdc: ledger.spentTodayUsdc + amount,
    paidUnderPlanUsdc: ledger.paidUnderPlanUsdc + amount,
  };
  log({
    event: "instalment-paid",
    planId: plan.planId,
    payTxHash,
    amountUsdc: amount.toString(),
    payee: payTo,
    paymentsDone: plan.paymentsDone + 1,
  });

  return {
    swapTxHash: swap.swapTxHash,
    payTxHash,
    amountPaidUsdc: amount,
    ledger: nextLedger,
    paymentsDone: plan.paymentsDone + 1,
  };
}

// ---------------------------------------------------------------------------
// Full executor
// ---------------------------------------------------------------------------

export interface ExecutorPlan extends PlanTerms {
  payer?: string;
  /** ENS name to re-resolve at settlement (null/absent = address payee). */
  payeeName?: string | null;
  status?: PlanStatus;
  ceilingUsdc?: bigint;
  nextDueAt?: number | null;
}

/** Adapt a registry plan to the executor's plan view. */
export function executorPlanFromLocal(plan: LocalPlan): ExecutorPlan {
  return {
    planId: plan.planId,
    payer: plan.payer,
    payee: plan.payee,
    payeeName: plan.payeeName,
    amountUsdc: plan.amountUsdc,
    payments: plan.payments,
    paymentsDone: plan.paymentsDone,
    tokenIn: plan.tokenIn,
    amountInPerInstalment: plan.amountInPerInstalment,
    status: plan.status,
    ceilingUsdc: plan.ceiling.ceilingUsdc,
    nextDueAt: plan.nextDueAt,
  };
}

export type SettlementStatus =
  | "REQUESTED"
  | "GUARDRAIL_PASSED"
  | "GUARDRAIL_REFUSED"
  | "EXECUTING"
  | "COMPLETED"
  | "FAILED"
  | "PENDING_RECONCILE";

export interface SettlementRecord {
  instalmentKey: string;
  planId: string;
  instalmentIndex: number;
  status: SettlementStatus;
  amountUsdc: bigint;
  payee: string;
  payeeName?: string | null;
  resolvedVia?: string;
  /** Resolver address the UR returned at settlement-time resolution. */
  resolvedResolver?: string;
  wrapTxHash?: string;
  swapTxHash?: string;
  payTxHash?: string;
  swapAmountOutUsdc?: bigint;
  routing?: string;
  priceImpact?: number;
  payeeBalanceBeforeUsdc?: bigint;
  failureReason?: string;
  payReverted?: boolean;
  createdAt: number;
  updatedAt: number;
  resultHash?: string;
  /**
   * Hedera leg evidence (HSS schedule ref, HCS audit tx/sequence, SPRC
   * receipt status, errors). Absent when the Hedera leg is disabled;
   * Hedera failures land in `hedera.errors` and never block settlement.
   */
  hedera?: HederaRecord;
}

export interface SettlementStore {
  get(instalmentKey: string): SettlementRecord | null;
  save(record: SettlementRecord): void;
}

export class InMemorySettlementStore implements SettlementStore {
  private records = new Map<string, SettlementRecord>();
  get(instalmentKey: string): SettlementRecord | null {
    const r = this.records.get(instalmentKey);
    return r ? structuredClone(r) : null;
  }
  save(record: SettlementRecord): void {
    this.records.set(record.instalmentKey, structuredClone(record));
  }
}

function serializeSettlementRecord(r: SettlementRecord): Record<string, unknown> {
  return {
    ...r,
    amountUsdc: r.amountUsdc.toString(),
    swapAmountOutUsdc: r.swapAmountOutUsdc?.toString(),
    payeeBalanceBeforeUsdc: r.payeeBalanceBeforeUsdc?.toString(),
  };
}

function deserializeSettlementRecord(raw: any): SettlementRecord {
  return {
    ...raw,
    amountUsdc: BigInt(raw.amountUsdc),
    swapAmountOutUsdc: raw.swapAmountOutUsdc != null ? BigInt(raw.swapAmountOutUsdc) : undefined,
    payeeBalanceBeforeUsdc:
      raw.payeeBalanceBeforeUsdc != null ? BigInt(raw.payeeBalanceBeforeUsdc) : undefined,
  };
}

/**
 * JSON-file settlement store: reconcile state (swap/pay hashes, payee
 * balance evidence) survives watcher restarts, so an instalment whose
 * pay outcome was ambiguous is reconciled after a restart — never
 * blind-retried. The file is agent state, gitignored like the plan book.
 */
export class FileSettlementStore implements SettlementStore {
  private records = new Map<string, SettlementRecord>();

  constructor(private path: string) {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8").trim();
      if (text) {
        const parsed = JSON.parse(text);
        const list: any[] = Array.isArray(parsed) ? parsed : Object.values(parsed ?? {});
        for (const raw of list) {
          const record = deserializeSettlementRecord(raw);
          this.records.set(record.instalmentKey, record);
        }
      }
    }
  }

  get(instalmentKey: string): SettlementRecord | null {
    const r = this.records.get(instalmentKey);
    return r ? structuredClone(r) : null;
  }

  save(record: SettlementRecord): void {
    this.records.set(record.instalmentKey, structuredClone(record));
    mkdirSync(dirname(this.path), { recursive: true });
    const list = [...this.records.values()].map(serializeSettlementRecord);
    writeFileSync(this.path, JSON.stringify(list, null, 2) + "\n", "utf8");
  }
}

export class SettlementReconcileError extends Error {
  code = "RECONCILE_REQUIRED" as const;
  record: SettlementRecord;
  constructor(record: SettlementRecord, message: string) {
    super(message);
    this.name = "SettlementReconcileError";
    this.record = record;
  }
}

export function instalmentKey(planId: string, instalmentIndex: number): string {
  return `${planId}:${instalmentIndex}`;
}

/** keccak256 over the canonical settlement record (audit result hash, §12.1.4). */
export function settlementResultHash(record: SettlementRecord): string {
  const canonical = JSON.stringify({
    instalmentKey: record.instalmentKey,
    planId: record.planId,
    instalmentIndex: record.instalmentIndex,
    amountUsdc: record.amountUsdc.toString(),
    payee: record.payee.toLowerCase(),
    swapTxHash: record.swapTxHash ?? null,
    payTxHash: record.payTxHash ?? null,
    routing: record.routing ?? null,
  });
  return keccak256(toHex(canonical));
}

export interface QuoteAssertionContext {
  routing: string;
  quote: Record<string, any>;
  permitData: Record<string, any> | null;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  swapper: string;
  fetchedAt: number;
}

function parsePriceImpact(quote: Record<string, any>): number | null {
  const raw = quote?.priceImpact;
  if (raw === undefined || raw === null) return null;
  const num = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(num) ? num : null;
}

/**
 * Assert a Uniswap quote is safe to settle this instalment with. Runs
 * BEFORE Permit2 signing / /swap / broadcast (wired via executeSwapViaApi's
 * assertQuote hook). Throws GuardrailRejection on any mismatch — this is
 * the "validate A, execute B" gap closer of BUILD-SPEC §12.1.3.
 */
export function assertQuoteForInstalment(
  ctx: QuoteAssertionContext,
  expect: {
    amountUsdc: bigint;
    maxPriceImpactPercent: number;
    routerAllowlist: string[];
    log?: (event: Record<string, unknown>) => void;
  },
): { priceImpact: number; amountOutUsdc: bigint } {
  const log = expect.log ?? (() => {});
  const reject = (code: GuardrailCode, message: string): never => {
    log({ event: "quote-assertion-rejection", code, routing: ctx.routing, reason: message });
    throw new GuardrailRejection(code, message);
  };

  try {
    assertExecutableRouting(ctx.routing);
  } catch (err) {
    if (err instanceof RoutingRejection) reject("ROUTING_REJECTED", err.message);
    throw err;
  }
  if (ctx.routing !== "CLASSIC") {
    reject(
      "ROUTING_REJECTED",
      `settlement requires CLASSIC routing (funding token -> USDC via /swap); got ${ctx.routing} — WRAP/UNWRAP belong to the funding step, not settlement`,
    );
  }

  const priceImpact = parsePriceImpact(ctx.quote);
  if (priceImpact === null) {
    reject("PRICE_IMPACT", "quote carries no usable priceImpact — refusing to settle blind on a thin testnet pool");
  }
  if (priceImpact! > expect.maxPriceImpactPercent) {
    reject(
      "PRICE_IMPACT",
      `quote price impact ${priceImpact} exceeds configured maximum ${expect.maxPriceImpactPercent} — instalment rejected before broadcast`,
    );
  }

  const outRaw = ctx.quote?.output?.amount;
  if (outRaw === undefined || outRaw === null) reject("QUOTE_MISMATCH", "quote has no output amount");
  let amountOutUsdc = 0n;
  try {
    amountOutUsdc = BigInt(outRaw);
  } catch {
    reject("QUOTE_MISMATCH", `quote output amount is not an integer: ${outRaw}`);
  }
  if (amountOutUsdc < expect.amountUsdc) {
    reject(
      "INSUFFICIENT_SWAP_OUTPUT",
      `quoted output ${amountOutUsdc} USDC is below instalment ${expect.amountUsdc} — refusing before broadcast (no partial payment, no wasted swap)`,
    );
  }
  const outToken = ctx.quote?.output?.token ?? ctx.quote?.tokenOut;
  if (outToken && String(outToken).toLowerCase() !== ctx.tokenOut.toLowerCase()) {
    reject("QUOTE_MISMATCH", `quote output token ${outToken} is not the settlement token ${ctx.tokenOut}`);
  }
  const inRaw = ctx.quote?.input?.amount;
  if (inRaw !== undefined && inRaw !== null && BigInt(inRaw) !== ctx.amountIn) {
    reject("QUOTE_MISMATCH", `quote input amount ${inRaw} does not match instalment input ${ctx.amountIn}`);
  }
  const quoteSwapper = ctx.quote?.swapper;
  if (quoteSwapper && String(quoteSwapper).toLowerCase() !== ctx.swapper.toLowerCase()) {
    reject("QUOTE_MISMATCH", `quote swapper ${quoteSwapper} is not the agent wallet ${ctx.swapper}`);
  }

  if (ctx.permitData) {
    const values = ctx.permitData.values ?? {};
    const spender = values.spender;
    if (spender && !expect.routerAllowlist.map((a) => a.toLowerCase()).includes(String(spender).toLowerCase())) {
      reject("PERMIT_CEILING", `Permit2 spender ${spender} is not in the router allowlist — refusing to sign`);
    }
    const permitAmount = values.details?.amount ?? values.amount;
    if (permitAmount !== undefined && permitAmount !== null && BigInt(permitAmount) > ctx.amountIn) {
      reject(
        "PERMIT_CEILING",
        `Permit2 amount ${permitAmount} exceeds this instalment's input ceiling ${ctx.amountIn} — approve a ceiling, pay per use: signatures never exceed the instalment`,
      );
    }
    const permitToken = values.details?.token ?? values.token;
    if (permitToken && String(permitToken).toLowerCase() !== ctx.tokenIn.toLowerCase()) {
      reject("PERMIT_CEILING", `Permit2 token ${permitToken} is not the funding token ${ctx.tokenIn}`);
    }
  }

  log({
    event: "quote-assertions-passed",
    routing: ctx.routing,
    priceImpact,
    amountOutUsdc: amountOutUsdc.toString(),
  });
  return { priceImpact: priceImpact!, amountOutUsdc };
}

export interface RegistryLike {
  recordSettlement(
    planId: string,
    outcome: { instalmentIndex: number; swapTxHash: string; payTxHash: string; amountUsdc: bigint; settledAt?: number },
  ): unknown;
  recordInstalmentFailure(
    planId: string,
    outcome: {
      instalmentIndex: number;
      status: "failed" | "pending_reconcile";
      swapTxHash?: string;
      payTxHash?: string;
      swapAmountOutUsdc?: bigint;
    },
  ): unknown;
}

export interface ExecuteDueArgs {
  plan: ExecutorPlan;
  guardrails: GuardrailConfig;
  ledger: SettlementLedger;
  /** Defaults to plan.paymentsDone. */
  instalmentIndex?: number;
  requestedAmountUsdc?: bigint;
  payTo?: string;
  /** When true, reject instalments whose nextDueAt is in the future. Default false (run-once/demo settle now). */
  requireDue?: boolean;
  now?: () => number;
  /** ENS resolver (real: resolvePayeeName). Required when plan.payeeName is set. */
  resolveEns?: (name: string) => Promise<{ address: string; via: string; resolver?: string }>;
  /** Injected Uniswap + chain clients (real: createUniswapClient + viem clients). */
  uniswap: { client: UniswapClient; account: any; publicClient: any; walletClient: any };
  /** Swap executor override for tests; default executeSwapViaApi. */
  swapExecutor?: typeof executeSwapViaApi;
  /** eth_call simulation of the USDC transfer, run before broadcast. */
  simulatePay: (to: string, amountUsdc: bigint) => Promise<void>;
  /** Broadcast the USDC transfer; resolves with the tx hash. */
  transferUsdc: (to: string, amountUsdc: bigint) => Promise<string>;
  /** Receipt lookup for reconciliation; null = not found/pending. */
  getReceipt?: (hash: string) => Promise<{ status: string } | null>;
  /** Payee USDC balance reader for reconciliation evidence. */
  getPayeeUsdcBalance?: (address: string) => Promise<bigint>;
  store?: SettlementStore;
  registry?: RegistryLike;
  /** Fresh plan+ledger re-read for the pre-broadcast / pre-pay guardrail re-checks. */
  refreshState?: () => Promise<{ plan: ExecutorPlan; ledger: SettlementLedger } | null>;
  /** Funding WRAP tx hash (CLI/watch funding step), carried into the audit record. */
  wrapTxHash?: string;
  /** HSS schedule ref recorded for this plan (Hedera trigger), carried into the audit record. */
  hederaScheduleId?: string;
  /**
   * Hedera decision-audit hook (HCS publish + SPRC receipt attempt).
   * Called when settlement reaches COMPLETED or a guardrail refusal.
   * Failure-isolated by contract: the hook never throws, and any Hedera
   * failure is recorded on the settlement record — settlement proceeds
   * regardless. Absent = Hedera leg disabled.
   */
  hederaAudit?: HederaAuditHook;
  log?: (event: Record<string, unknown>) => void;
}

export interface ExecuteDueResult extends SettleResult {
  instalmentIndex: number;
  routing: string;
  priceImpact?: number;
  resolvedPayee: string;
  resolvedVia?: string;
  record: SettlementRecord;
  /** True when an already-completed record was returned without moving money again. */
  idempotentReplay?: boolean;
}

function resultFromRecord(record: SettlementRecord, ledger: SettlementLedger, paymentsDone: number): ExecuteDueResult {
  return {
    swapTxHash: record.swapTxHash ?? "",
    payTxHash: record.payTxHash ?? "",
    amountPaidUsdc: record.amountUsdc,
    ledger,
    paymentsDone,
    instalmentIndex: record.instalmentIndex,
    routing: record.routing ?? "CLASSIC",
    priceImpact: record.priceImpact,
    resolvedPayee: record.payee,
    resolvedVia: record.resolvedVia,
    record,
  };
}

function extractTxHash(err: unknown): string | undefined {
  const anyErr = err as any;
  if (typeof anyErr?.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(anyErr.txHash)) return anyErr.txHash;
  if (typeof anyErr?.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(anyErr.hash)) return anyErr.hash;
  const msg = err instanceof Error ? err.message : String(err);
  const m = msg.match(/0x[0-9a-fA-F]{64}/);
  return m ? m[0] : undefined;
}

export type ReconcileOutcome = "completed" | "pay-reverted-retryable" | "not-paid-retryable" | "still-pending";

/** Build the Hedera audit input for a settlement record's current state. */
export function hederaAuditInputFromRecord(
  record: SettlementRecord,
  extra: { guardrailCode?: string; guardrailReason?: string; scheduleId?: string; decidedAt: number },
): HederaAuditInput {
  const completed = record.status === "COMPLETED";
  return {
    planId: record.planId,
    instalmentIndex: record.instalmentIndex,
    outcome: completed ? "COMPLETED" : "GUARDRAIL_REFUSED",
    amountUsdc: record.amountUsdc.toString(),
    payee: record.payee,
    payeeName: record.payeeName ?? null,
    resolvedVia: record.resolvedVia,
    guardrailCode: extra.guardrailCode,
    guardrailReason: extra.guardrailReason ?? (completed ? undefined : record.failureReason),
    routing: record.routing,
    priceImpact: record.priceImpact,
    wrapTxHash: record.wrapTxHash,
    swapTxHash: record.swapTxHash,
    payTxHash: record.payTxHash,
    resultHash: record.resultHash,
    scheduleId: extra.scheduleId ?? record.hedera?.scheduleId,
    payeeBalanceBeforeUsdc: record.payeeBalanceBeforeUsdc?.toString(),
    payeeBalanceAfterUsdc:
      completed && record.payeeBalanceBeforeUsdc !== undefined
        ? (record.payeeBalanceBeforeUsdc + record.amountUsdc).toString()
        : undefined,
    decidedAt: extra.decidedAt,
  };
}

/**
 * Publish the Hedera decision audit for a record that just reached
 * COMPLETED or a guardrail refusal, and persist the returned evidence
 * on the record. Failure isolation is enforced twice: the hook never
 * throws by contract, and this wrapper catches anything anyway — a
 * Hedera failure is recorded in `record.hedera.errors`, logged, and
 * settlement proceeds exactly as it would with the leg disabled.
 */
export async function publishHederaAudit(args: {
  record: SettlementRecord;
  hook?: HederaAuditHook;
  guardrailCode?: string;
  guardrailReason?: string;
  scheduleId?: string;
  store?: SettlementStore;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
}): Promise<void> {
  const { record, hook } = args;
  if (!hook) return;
  const log = args.log ?? (() => {});
  const now = args.now ?? Date.now;
  try {
    const input = hederaAuditInputFromRecord(record, {
      guardrailCode: args.guardrailCode,
      guardrailReason: args.guardrailReason,
      scheduleId: args.scheduleId,
      decidedAt: now(),
    });
    const hedera = await hook(input);
    record.hedera = mergeHederaRecord(record.hedera, hedera);
    record.updatedAt = now();
    args.store?.save(record);
    log({
      event: "hedera-audit-recorded",
      instalmentKey: record.instalmentKey,
      outcome: input.outcome,
      hcsSequence: record.hedera.hcsSequence,
      hcsTx: record.hedera.hcsTx,
      receiptStatus: record.hedera.receiptStatus,
      errors: record.hedera.errors,
    });
  } catch (err) {
    // The hook contract says this cannot happen; record it honestly if it does.
    const reason = `Hedera audit hook threw unexpectedly: ${err instanceof Error ? err.message : String(err)}`;
    record.hedera = mergeHederaRecord(record.hedera, { errors: [reason] });
    record.updatedAt = now();
    args.store?.save(record);
    log({ event: "hedera-audit-hook-threw", instalmentKey: record.instalmentKey, reason });
  }
}

/**
 * Reconcile an uncertain settlement BEFORE any retry: pay-tx receipt first,
 * then payee-balance evidence. Never re-pays on uncertainty.
 */
export async function reconcileSettlement(args: {
  record: SettlementRecord;
  getReceipt?: (hash: string) => Promise<{ status: string } | null>;
  getPayeeUsdcBalance?: (address: string) => Promise<bigint>;
  store?: SettlementStore;
  registry?: RegistryLike;
  /** Hedera audit hook; a reconcile-completed settlement publishes its audit too. */
  hederaAudit?: HederaAuditHook;
  hederaScheduleId?: string;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
}): Promise<{ outcome: ReconcileOutcome; record: SettlementRecord }> {
  const log = args.log ?? (() => {});
  const now = args.now ?? Date.now;
  const record = structuredClone(args.record);
  if (record.status === "COMPLETED") return { outcome: "completed", record };

  const transition = (to: SettlementStatus, extra: Record<string, unknown> = {}) => {
    const from = record.status;
    record.status = to;
    record.updatedAt = now();
    args.store?.save(record);
    log({
      event: "settlement-transition",
      instalmentKey: record.instalmentKey,
      planId: record.planId,
      instalmentIndex: record.instalmentIndex,
      from,
      to,
      ...(to === "COMPLETED" ? { resultHash: record.resultHash } : {}),
      ...extra,
    });
  };

  const complete = async (evidence: string) => {
    record.resultHash = settlementResultHash(record);
    transition("COMPLETED", { evidence });
    if (record.swapTxHash && record.payTxHash) {
      args.registry?.recordSettlement(record.planId, {
        instalmentIndex: record.instalmentIndex,
        swapTxHash: record.swapTxHash,
        payTxHash: record.payTxHash,
        amountUsdc: record.amountUsdc,
        settledAt: record.updatedAt,
      });
    }
    await publishHederaAudit({
      record,
      hook: args.hederaAudit,
      scheduleId: args.hederaScheduleId,
      store: args.store,
      now,
      log,
    });
    log({ event: "reconcile-completed", instalmentKey: record.instalmentKey, evidence, payTxHash: record.payTxHash });
    return { outcome: "completed" as const, record };
  };

  if (record.payTxHash && args.getReceipt) {
    let receipt: { status: string } | null = null;
    try {
      receipt = await args.getReceipt(record.payTxHash);
    } catch {
      receipt = null;
    }
    if (receipt?.status === "success") return complete("pay-tx-receipt-success");
    if (receipt?.status === "reverted") {
      record.payReverted = true;
      record.failureReason = "pay tx reverted on-chain — pay leg may be retried, swap must not repeat";
      transition("FAILED", { reason: record.failureReason });
      args.registry?.recordInstalmentFailure(record.planId, {
        instalmentIndex: record.instalmentIndex,
        status: "failed",
        swapTxHash: record.swapTxHash,
        payTxHash: record.payTxHash,
        swapAmountOutUsdc: record.swapAmountOutUsdc,
      });
      log({ event: "reconcile-pay-reverted", instalmentKey: record.instalmentKey, payTxHash: record.payTxHash });
      return { outcome: "pay-reverted-retryable", record };
    }
    // Receipt unknown: fall through to balance evidence, else still pending.
  }

  if (args.getPayeeUsdcBalance && record.payeeBalanceBeforeUsdc !== undefined) {
    const balance = await args.getPayeeUsdcBalance(record.payee);
    if (balance >= record.payeeBalanceBeforeUsdc + record.amountUsdc) {
      return complete("payee-balance-increased");
    }
    if (!record.payTxHash) {
      record.failureReason = "no pay tx hash and payee balance unchanged — payment never landed, pay leg may be retried";
      transition("FAILED", { reason: record.failureReason });
      args.registry?.recordInstalmentFailure(record.planId, {
        instalmentIndex: record.instalmentIndex,
        status: "failed",
        swapTxHash: record.swapTxHash,
        swapAmountOutUsdc: record.swapAmountOutUsdc,
      });
      log({ event: "reconcile-not-paid", instalmentKey: record.instalmentKey });
      return { outcome: "not-paid-retryable", record };
    }
  }

  transition("PENDING_RECONCILE");
  log({ event: "reconcile-still-pending", instalmentKey: record.instalmentKey, payTxHash: record.payTxHash });
  return { outcome: "still-pending", record };
}

/**
 * Execute one due instalment end-to-end with reconciliation. See the file
 * header for the full flow and the reconcile-before-retry contract.
 */
export async function executeDueInstalment(args: ExecuteDueArgs): Promise<ExecuteDueResult> {
  const log = args.log ?? (() => {});
  const now = args.now ?? Date.now;
  const store = args.store ?? new InMemorySettlementStore();
  const plan = args.plan;
  const instalmentIndex = args.instalmentIndex ?? plan.paymentsDone;
  const amount = args.requestedAmountUsdc ?? plan.amountUsdc;
  const key = instalmentKey(plan.planId, instalmentIndex);
  const tokenOut = args.guardrails.tokenOutUsdc ?? SEPOLIA_TOKENS.USDC;
  const routerAllowlist = args.guardrails.routerAllowlist ?? [SEPOLIA_UNIVERSAL_ROUTER_2_1_2];
  const maxPriceImpact = args.guardrails.maxPriceImpactPercent ?? 5;

  const save = (record: SettlementRecord) => {
    record.updatedAt = now();
    store.save(record);
    return record;
  };

  // 0. Idempotency / reconcile-before-retry: an existing record decides
  //    what may run. Completed -> replay. Uncertain -> reconcile first.
  let record = store.get(key);
  let payOnly = false;

  /** Persist a lifecycle transition and log it (REQUESTED -> ... -> COMPLETED/FAILED). */
  const transition = (to: SettlementStatus, extra: Record<string, unknown> = {}) => {
    if (!record) throw new Error("settlement transition before record exists");
    const from = record.status;
    record.status = to;
    save(record);
    log({
      event: "settlement-transition",
      instalmentKey: key,
      planId: plan.planId,
      instalmentIndex,
      from,
      to,
      ...(to === "COMPLETED" ? { resultHash: record.resultHash } : {}),
      ...extra,
    });
  };

  if (record) {
    if (record.status === "COMPLETED") {
      log({ event: "idempotent-replay", instalmentKey: key, payTxHash: record.payTxHash });
      // Heal a registry that missed the original recordSettlement (crash
      // between pay and registry write): recording is idempotent per
      // payTxHash, so a replay re-records safely and never double-pays.
      if (args.registry && record.swapTxHash && record.payTxHash) {
        try {
          args.registry.recordSettlement(record.planId, {
            instalmentIndex: record.instalmentIndex,
            swapTxHash: record.swapTxHash,
            payTxHash: record.payTxHash,
            amountUsdc: record.amountUsdc,
            settledAt: record.updatedAt,
          });
        } catch (err) {
          log({
            event: "registry-rerecord-failed",
            instalmentKey: key,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
      // Backfill the Hedera audit if this instalment completed before the
      // leg was enabled (or its first publish failed): the audit trail
      // should carry every completed decision exactly once.
      if (args.hederaAudit && !record.hedera?.hcsSequence) {
        if (args.wrapTxHash && !record.wrapTxHash) record.wrapTxHash = args.wrapTxHash;
        await publishHederaAudit({
          record,
          hook: args.hederaAudit,
          scheduleId: args.hederaScheduleId,
          store,
          now,
          log,
        });
      }
      return { ...resultFromRecord(record, args.ledger, plan.paymentsDone), idempotentReplay: true };
    }
    // Only uncertain states reconcile. A FAILED record (e.g. pay tx known
    // reverted) is already reconciled — it goes straight to the pay-only
    // retry below and must never be "completed" by a later receipt read.
    // GUARDRAIL_REFUSED / REQUESTED / GUARDRAIL_PASSED records never moved
    // money (a landed swap flips the record to EXECUTING first), so they
    // fall through to a fresh attempt.
    if (record.status === "PENDING_RECONCILE" || record.status === "EXECUTING") {
      const rec = await reconcileSettlement({
        record,
        getReceipt: args.getReceipt,
        getPayeeUsdcBalance: args.getPayeeUsdcBalance,
        store,
        registry: args.registry,
        hederaAudit: args.hederaAudit,
        hederaScheduleId: args.hederaScheduleId,
        now,
        log,
      });
      record = rec.record;
      if (rec.outcome === "completed") {
        const ledger = {
          spentTodayUsdc: args.ledger.spentTodayUsdc + amount,
          paidUnderPlanUsdc: args.ledger.paidUnderPlanUsdc + amount,
        };
        return resultFromRecord(record, ledger, instalmentIndex + 1);
      }
      if (rec.outcome === "still-pending") {
        throw new SettlementReconcileError(
          record,
          `instalment ${key} outcome is still uncertain — refusing to retry a payment blind; reconcile again once the pay tx is visible`,
        );
      }
      // Retryable: pay leg only when the swap already landed with enough output.
      payOnly = Boolean(record.swapTxHash && (record.swapAmountOutUsdc ?? 0n) >= amount);
    } else if (record.status === "FAILED") {
      payOnly = Boolean(record.swapTxHash && (record.swapAmountOutUsdc ?? 0n) >= amount);
    }
  }

  // 1. Open the attempt: the record exists (REQUESTED) before ENS
  //    resolution or guardrails run, so a refusal is persisted and
  //    logged as GUARDRAIL_REFUSED — a blocked payment leaves the same
  //    audit trail as a settled one, and stays retryable next poll.
  if (!record) {
    record = {
      instalmentKey: key,
      planId: plan.planId,
      instalmentIndex,
      status: "REQUESTED",
      amountUsdc: amount,
      payee: plan.payee,
      payeeName: plan.payeeName ?? null,
      wrapTxHash: args.wrapTxHash,
      createdAt: now(),
      updatedAt: now(),
    };
    save(record);
    log({
      event: "settlement-transition",
      instalmentKey: key,
      planId: plan.planId,
      instalmentIndex,
      from: null,
      to: "REQUESTED",
      amountUsdc: amount.toString(),
      payee: plan.payee,
      payeeName: plan.payeeName ?? null,
    });
  } else {
    record.amountUsdc = amount;
    transition("REQUESTED", { retry: true, payOnly });
  }

  // 2. Resolve the payee + guardrails phase 1. ENS names re-resolve at
  //    settlement time; a resolution that no longer matches the approved
  //    address is refused. Any refusal transitions to GUARDRAIL_REFUSED
  //    (no quote, no signature, no broadcast) and rethrows.
  let payee = plan.payee;
  let resolvedVia: string | undefined;
  let resolvedResolver: string | undefined;
  let payTo = args.payTo ?? payee;
  try {
    if (plan.payeeName) {
      if (!args.resolveEns) {
        throw new GuardrailRejection("ENS_RESOLUTION_FAILED", `plan payee is ENS name ${plan.payeeName} but no ENS resolver was injected`);
      }
      let resolved: { address: string; via: string; resolver?: string };
      try {
        resolved = await args.resolveEns(plan.payeeName);
      } catch (err) {
        throw new GuardrailRejection(
          "ENS_RESOLUTION_FAILED",
          `ENS name ${plan.payeeName} did not resolve (${err instanceof Error ? err.message : String(err)}) — refusing to pay`,
        );
      }
      resolvedVia = resolved.via;
      resolvedResolver = resolved.resolver;
      if (resolved.address.toLowerCase() !== plan.payee.toLowerCase()) {
        log({
          event: "guardrail-rejection",
          code: "PAYEE_RESOLUTION_CHANGED",
          planId: plan.planId,
          payeeName: plan.payeeName,
          approvedPayee: plan.payee,
          resolvedPayee: resolved.address,
        });
        throw new GuardrailRejection(
          "PAYEE_RESOLUTION_CHANGED",
          `${plan.payeeName} now resolves to ${resolved.address}, not the approved payee ${plan.payee} — refusing to pay a changed address`,
        );
      }
      payee = resolved.address;
    }
    payTo = args.payTo ?? payee;

    assertGuardrails({
      plan: { ...plan, payee },
      guardrails: args.guardrails,
      ledger: args.ledger,
      amount,
      payTo,
      nowMs: now(),
      requireDue: args.requireDue,
      log,
      phase: "pre-quote",
    });
  } catch (err) {
    if (err instanceof GuardrailRejection) {
      record.failureReason = err.message;
      transition("GUARDRAIL_REFUSED", { code: err.code, reason: err.message });
      // A refusal is a decision: it gets the same public HCS audit trail
      // as a payment (failure-isolated — the refusal stands either way).
      await publishHederaAudit({
        record,
        hook: args.hederaAudit,
        guardrailCode: err.code,
        guardrailReason: err.message,
        scheduleId: args.hederaScheduleId,
        store,
        now,
        log,
      });
    }
    throw err;
  }

  record.payee = payee;
  record.resolvedVia = resolvedVia ?? record.resolvedVia;
  record.resolvedResolver = resolvedResolver ?? record.resolvedResolver;
  record.failureReason = undefined;
  if (args.getPayeeUsdcBalance && record.payeeBalanceBeforeUsdc === undefined) {
    record.payeeBalanceBeforeUsdc = await args.getPayeeUsdcBalance(payee);
  }
  transition("GUARDRAIL_PASSED", { payee, resolvedVia: record.resolvedVia, resolvedResolver: record.resolvedResolver, payOnly });

  // Fresh-state guardrail re-check (phase 2): the plan may have been
  // cancelled/paused or the ceiling consumed since phase 1.
  const recheck = async (phase: string) => {
    if (!args.refreshState) return;
    const fresh = await args.refreshState();
    if (!fresh) return;
    assertGuardrails({
      plan: { ...fresh.plan, payee },
      guardrails: args.guardrails,
      ledger: fresh.ledger,
      amount,
      payTo,
      nowMs: now(),
      requireDue: args.requireDue,
      log,
      phase,
    });
    if (fresh.plan.paymentsDone !== instalmentIndex) {
      throw new GuardrailRejection(
        "PLAN_NOT_ACTIVE",
        `plan ${plan.planId} paymentsDone moved to ${fresh.plan.paymentsDone} (expected ${instalmentIndex}) — refusing to settle out of order`,
      );
    }
  };

  // 3. Swap (skipped on a pay-only retry: the swap already landed once).
  if (!payOnly) {
    const swapExecutor = args.swapExecutor ?? executeSwapViaApi;
    let asserted: { priceImpact: number; amountOutUsdc: bigint } | undefined;
    let swap: ExecuteSwapResult;
    try {
      swap = await swapExecutor({
        client: args.uniswap.client,
        account: args.uniswap.account,
        publicClient: args.uniswap.publicClient,
        walletClient: args.uniswap.walletClient,
        tokenIn: plan.tokenIn,
        tokenOut,
        amountIn: plan.amountInPerInstalment,
        routerAllowlist,
        now,
        log,
        assertQuote: async (ctx) => {
          asserted = assertQuoteForInstalment(ctx, {
            amountUsdc: amount,
            maxPriceImpactPercent: maxPriceImpact,
            routerAllowlist,
            log,
          });
          await recheck("pre-broadcast");
        },
      });
    } catch (err) {
      record.failureReason = err instanceof Error ? err.message : String(err);
      transition("FAILED", {
        reason: record.failureReason,
        ...(err instanceof GuardrailRejection ? { code: err.code } : {}),
      });
      args.registry?.recordInstalmentFailure(plan.planId, { instalmentIndex, status: "failed" });
      // Quote-assertion / routing rejections are guardrail decisions:
      // publish the refusal audit before rethrowing (failure-isolated).
      if (err instanceof GuardrailRejection || err instanceof RoutingRejection) {
        await publishHederaAudit({
          record,
          hook: args.hederaAudit,
          guardrailCode: err instanceof GuardrailRejection ? err.code : "ROUTING_REJECTED",
          guardrailReason: record.failureReason,
          scheduleId: args.hederaScheduleId,
          store,
          now,
          log,
        });
      }
      // executeSwapViaApi asserts routing before the assertQuote hook;
      // normalize its rejection into the executor's guardrail vocabulary.
      if (err instanceof RoutingRejection) throw new GuardrailRejection("ROUTING_REJECTED", err.message);
      throw err;
    }
    record.swapTxHash = swap.swapTxHash;
    record.routing = swap.routing;
    record.priceImpact = asserted?.priceImpact ?? swap.priceImpact;
    record.swapAmountOutUsdc = asserted?.amountOutUsdc ?? BigInt(swap.amountOut);
    transition("EXECUTING", {
      swapTxHash: swap.swapTxHash,
      routing: swap.routing,
      priceImpact: record.priceImpact,
      swapAmountOutUsdc: record.swapAmountOutUsdc.toString(),
    });
    log({
      event: "swap-settled",
      planId: plan.planId,
      instalmentKey: key,
      swapTxHash: swap.swapTxHash,
      amountOutUsdc: record.swapAmountOutUsdc.toString(),
      routing: swap.routing,
      priceImpact: record.priceImpact,
    });
    if (record.swapAmountOutUsdc < amount) {
      record.failureReason = `swap output ${record.swapAmountOutUsdc} below instalment ${amount}`;
      transition("FAILED", { code: "INSUFFICIENT_SWAP_OUTPUT", reason: record.failureReason });
      args.registry?.recordInstalmentFailure(plan.planId, {
        instalmentIndex,
        status: "failed",
        swapTxHash: record.swapTxHash,
        swapAmountOutUsdc: record.swapAmountOutUsdc,
      });
      await publishHederaAudit({
        record,
        hook: args.hederaAudit,
        guardrailCode: "INSUFFICIENT_SWAP_OUTPUT",
        guardrailReason: record.failureReason,
        scheduleId: args.hederaScheduleId,
        store,
        now,
        log,
      });
      throw new GuardrailRejection(
        "INSUFFICIENT_SWAP_OUTPUT",
        `swap output ${record.swapAmountOutUsdc} USDC is below instalment ${amount} — refusing a partial payment (swap proceeds stay in agent escrow)`,
      );
    }
  } else {
    log({ event: "pay-only-retry", instalmentKey: key, swapTxHash: record.swapTxHash });
    record.payReverted = false;
    record.payTxHash = undefined;
    transition("EXECUTING", { payOnlyRetry: true, swapTxHash: record.swapTxHash });
  }

  // 4. Pay leg: re-check fresh state, simulate (eth_call), then broadcast.
  //    A pre-pay guardrail failure (plan cancelled/paused after the swap,
  //    ceiling consumed) fails the instalment with the swap evidence
  //    attached — the swap is never repeated, and the refusal is logged
  //    instead of escaping with the record stuck in EXECUTING.
  try {
    await recheck("pre-pay");
  } catch (err) {
    if (err instanceof GuardrailRejection) {
      record.failureReason = err.message;
      transition("FAILED", { code: err.code, phase: "pre-pay", reason: err.message });
      args.registry?.recordInstalmentFailure(plan.planId, {
        instalmentIndex,
        status: "failed",
        swapTxHash: record.swapTxHash,
        swapAmountOutUsdc: record.swapAmountOutUsdc,
      });
      await publishHederaAudit({
        record,
        hook: args.hederaAudit,
        guardrailCode: err.code,
        guardrailReason: err.message,
        scheduleId: args.hederaScheduleId,
        store,
        now,
        log,
      });
    }
    throw err;
  }
  try {
    await args.simulatePay(payTo, amount);
    log({ event: "pay-simulation-ok", instalmentKey: key, payee: payTo, amountUsdc: amount.toString() });
  } catch (err) {
    record.failureReason = `pay simulation failed: ${err instanceof Error ? err.message : String(err)}`;
    transition("FAILED", { code: "SIMULATION_FAILED", reason: record.failureReason });
    args.registry?.recordInstalmentFailure(plan.planId, {
      instalmentIndex,
      status: "failed",
      swapTxHash: record.swapTxHash,
      swapAmountOutUsdc: record.swapAmountOutUsdc,
    });
    await publishHederaAudit({
      record,
      hook: args.hederaAudit,
      guardrailCode: "SIMULATION_FAILED",
      guardrailReason: record.failureReason,
      scheduleId: args.hederaScheduleId,
      store,
      now,
      log,
    });
    throw new GuardrailRejection("SIMULATION_FAILED", record.failureReason);
  }

  let payTxHash: string;
  try {
    payTxHash = await args.transferUsdc(payTo, amount);
  } catch (err) {
    // Ambiguous outcome: the transfer may or may not have landed. Record
    // what we know and reconcile — never blind-retry.
    record.payTxHash = extractTxHash(err) ?? record.payTxHash;
    record.failureReason = err instanceof Error ? err.message : String(err);
    transition("PENDING_RECONCILE", { reason: record.failureReason, payTxHash: record.payTxHash });
    args.registry?.recordInstalmentFailure(plan.planId, {
      instalmentIndex,
      status: "pending_reconcile",
      swapTxHash: record.swapTxHash,
      payTxHash: record.payTxHash,
      swapAmountOutUsdc: record.swapAmountOutUsdc,
    });
    const rec = await reconcileSettlement({
      record,
      getReceipt: args.getReceipt,
      getPayeeUsdcBalance: args.getPayeeUsdcBalance,
      store,
      registry: args.registry,
      hederaAudit: args.hederaAudit,
      hederaScheduleId: args.hederaScheduleId,
      now,
      log,
    });
    record = rec.record;
    if (rec.outcome === "completed") {
      const ledger = {
        spentTodayUsdc: args.ledger.spentTodayUsdc + amount,
        paidUnderPlanUsdc: args.ledger.paidUnderPlanUsdc + amount,
      };
      return resultFromRecord(record, ledger, instalmentIndex + 1);
    }
    throw new SettlementReconcileError(
      record,
      `pay transfer for instalment ${key} failed ambiguously (${record.failureReason}) — outcome reconciled as ${rec.outcome}; no blind retry was attempted`,
    );
  }

  record.payTxHash = payTxHash;
  record.resultHash = settlementResultHash(record);
  transition("COMPLETED", { swapTxHash: record.swapTxHash, payTxHash });
  args.registry?.recordSettlement(plan.planId, {
    instalmentIndex,
    swapTxHash: record.swapTxHash ?? "",
    payTxHash,
    amountUsdc: amount,
    settledAt: record.updatedAt,
  });
  // The settlement is final before Hedera is touched: publish the HCS
  // decision audit (+ SPRC receipt attempt) failure-isolated, so a
  // Hedera failure can never block or reverse the payment above.
  await publishHederaAudit({
    record,
    hook: args.hederaAudit,
    scheduleId: args.hederaScheduleId,
    store,
    now,
    log,
  });
  const ledger: SettlementLedger = {
    spentTodayUsdc: args.ledger.spentTodayUsdc + amount,
    paidUnderPlanUsdc: args.ledger.paidUnderPlanUsdc + amount,
  };
  log({
    event: "instalment-paid",
    planId: plan.planId,
    instalmentKey: key,
    swapTxHash: record.swapTxHash,
    payTxHash,
    amountUsdc: amount.toString(),
    payee: payTo,
    paymentsDone: instalmentIndex + 1,
    resultHash: record.resultHash,
    ...(record.hedera
      ? {
          hederaHcsSequence: record.hedera.hcsSequence,
          hederaHcsTx: record.hedera.hcsTx,
          hederaReceiptStatus: record.hedera.receiptStatus,
          hederaErrors: record.hedera.errors,
        }
      : {}),
  });
  return resultFromRecord(record, ledger, instalmentIndex + 1);
}
