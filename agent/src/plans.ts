// SetPay Agent — plan discovery against the live SetPay vault on Lasna.
//
// The vault (Reactive Lasna, chain 5318007) is the plan registry + escrow
// from SetPay V2. The agent reads plans, matches a parsed intent to an
// existing active plan, or creates a new one (deposit -> createPlan with the
// scheduler's current tick). Plan amounts are denominated in USDC (6dp) by
// agent convention: the payee receives USDC; the subscriber may fund in
// another token, converted at settlement time via the Uniswap API.
//
// Cron100 tick on Lasna is ~2 minutes (SetPayVault docs), so
// intervalTicks = round(intervalSeconds / 120), minimum 1.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

import type { ParsedIntent } from "./parser.js";
import { mergeHederaRecord, type HederaRecord } from "./hedera.js";

export const LASNA_CHAIN_ID = 5318007;
export const LASNA_RPC = "https://lasna-rpc.rnk.dev/";
export const SETPAY_VAULT = "0x46Bcf7E15420B3D3336B8a2257708d0953817CF6";
export const SETPAY_SCHEDULER_V2 = "0x77404b64517faecCf332daFB22e5546C6A407213";
export const TICK_SECONDS = 120;

export const VAULT_ABI = [
  { name: "planCount", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    name: "plans",
    type: "function",
    stateMutability: "view",
    inputs: [{ type: "uint256" }],
    outputs: [
      { name: "payer", type: "address" },
      { name: "payee", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "intervalTicks", type: "uint256" },
      { name: "paymentsLeft", type: "uint256" },
      { name: "nextDueTick", type: "uint256" },
      { name: "active", type: "bool" },
    ],
  },
  { name: "balances", type: "function", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { name: "duePlanIds", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }, { type: "uint256" }], outputs: [{ type: "uint256[]" }] },
  { name: "deposit", type: "function", stateMutability: "payable", inputs: [], outputs: [] },
  {
    name: "createPlan",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
    outputs: [{ type: "uint256" }],
  },
  { name: "cancelPlan", type: "function", stateMutability: "nonpayable", inputs: [{ type: "uint256" }], outputs: [] },
] as const;

export const SCHEDULER_ABI = [
  { name: "tickCount", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

export interface OnChainPlan {
  planId: bigint;
  payer: string;
  payee: string;
  amount: bigint;
  intervalTicks: bigint;
  paymentsLeft: bigint;
  nextDueTick: bigint;
  active: boolean;
}

export function intervalSecondsToTicks(intervalSeconds: number): bigint {
  if (intervalSeconds <= 0) return 1n; // one-time plans still need a positive tick interval on-chain
  return BigInt(Math.max(1, Math.round(intervalSeconds / TICK_SECONDS)));
}

/** Read every plan from the vault registry. */
export async function readPlans(publicClient: any): Promise<OnChainPlan[]> {
  const count: bigint = await publicClient.readContract({
    address: SETPAY_VAULT,
    abi: VAULT_ABI,
    functionName: "planCount",
  });
  const plans: OnChainPlan[] = [];
  for (let id = 0n; id < count; id++) {
    const [payer, payee, amount, intervalTicks, paymentsLeft, nextDueTick, active] =
      await publicClient.readContract({
        address: SETPAY_VAULT,
        abi: VAULT_ABI,
        functionName: "plans",
        args: [id],
      });
    plans.push({ planId: id, payer, payee, amount, intervalTicks, paymentsLeft, nextDueTick, active });
  }
  return plans;
}

/**
 * Match a parsed intent to an existing active plan owned by `payer`:
 * same payee, same amount, same interval. Returns null when no plan matches
 * (the caller then creates one). Matching is exact — near-misses are not
 * silently treated as the same subscription.
 */
export function findMatchingPlan(
  intent: ParsedIntent,
  resolvedPayee: string,
  payer: string,
  plans: OnChainPlan[],
): OnChainPlan | null {
  const wantTicks = intervalSecondsToTicks(intent.intervalSeconds);
  for (const plan of plans) {
    if (!plan.active) continue;
    if (plan.payer.toLowerCase() !== payer.toLowerCase()) continue;
    if (plan.payee.toLowerCase() !== resolvedPayee.toLowerCase()) continue;
    if (plan.amount !== intent.amountWei) continue;
    if (plan.intervalTicks !== wantTicks) continue;
    return plan;
  }
  return null;
}

/** Due plan ids at the scheduler's current tick (watcher input). */
export async function readDuePlanIds(publicClient: any): Promise<{ tick: bigint; due: bigint[] }> {
  const tick: bigint = await publicClient.readContract({
    address: SETPAY_SCHEDULER_V2,
    abi: SCHEDULER_ABI,
    functionName: "tickCount",
  });
  const due: bigint[] = await publicClient.readContract({
    address: SETPAY_VAULT,
    abi: VAULT_ABI,
    functionName: "duePlanIds",
    args: [tick, 10n],
  });
  return { tick, due };
}

/**
 * Create a vault plan for an intent: top up the internal escrow balance if
 * short, then createPlan with the scheduler's live tick.
 */
export async function createPlanForIntent(args: {
  intent: ParsedIntent;
  resolvedPayee: string;
  payer: string;
  publicClient: any;
  walletClient: any;
  log?: (event: Record<string, unknown>) => void;
}): Promise<{ planId: bigint; createTxHash: string; depositTxHash?: string }> {
  const log = args.log ?? (() => {});
  const total = args.intent.amountWei * BigInt(args.intent.payments);
  const balance: bigint = await args.publicClient.readContract({
    address: SETPAY_VAULT,
    abi: VAULT_ABI,
    functionName: "balances",
    args: [args.payer],
  });
  let depositTxHash: string | undefined;
  if (balance < total) {
    depositTxHash = await args.walletClient.writeContract({
      address: SETPAY_VAULT,
      abi: VAULT_ABI,
      functionName: "deposit",
      value: total - balance,
    });
    await args.publicClient.waitForTransactionReceipt({ hash: depositTxHash });
    log({ step: "vault-deposit", txHash: depositTxHash, amount: (total - balance).toString() });
  }
  const tick: bigint = await args.publicClient.readContract({
    address: SETPAY_SCHEDULER_V2,
    abi: SCHEDULER_ABI,
    functionName: "tickCount",
  });
  const before: bigint = await args.publicClient.readContract({
    address: SETPAY_VAULT,
    abi: VAULT_ABI,
    functionName: "planCount",
  });
  const createTxHash = await args.walletClient.writeContract({
    address: SETPAY_VAULT,
    abi: VAULT_ABI,
    functionName: "createPlan",
    args: [
      args.resolvedPayee,
      args.intent.amountWei,
      intervalSecondsToTicks(args.intent.intervalSeconds),
      BigInt(args.intent.payments),
      tick,
    ],
  });
  const receipt = await args.publicClient.waitForTransactionReceipt({ hash: createTxHash });
  if (receipt.status !== "success") throw new Error(`createPlan tx ${createTxHash} reverted`);
  log({ step: "plan-created", txHash: createTxHash, planId: before.toString(), tick: tick.toString() });
  return { planId: before, createTxHash, depositTxHash };
}

/** Watcher dedup: an instalment is identified by (planId, tick) and runs once. */
export class DueDedup {
  private seen = new Set<string>();
  claim(planId: bigint, tick: bigint): boolean {
    const key = `${planId.toString()}:${tick.toString()}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }
}

/** Cancel a vault plan on-chain (subscriber/master-key action, never the agent's). */
export async function cancelPlanOnChain(args: {
  planId: bigint;
  publicClient: any;
  walletClient: any;
  log?: (event: Record<string, unknown>) => void;
}): Promise<{ cancelTxHash: string }> {
  const log = args.log ?? (() => {});
  const cancelTxHash = await args.walletClient.writeContract({
    address: SETPAY_VAULT,
    abi: VAULT_ABI,
    functionName: "cancelPlan",
    args: [args.planId],
  });
  const receipt = await args.publicClient.waitForTransactionReceipt({ hash: cancelTxHash });
  if (receipt.status !== "success") throw new Error(`cancelPlan tx ${cancelTxHash} reverted`);
  log({ step: "plan-cancelled-onchain", planId: args.planId.toString(), txHash: cancelTxHash });
  return { cancelTxHash };
}

// ---------------------------------------------------------------------------
// Local plan registry — the agent's durable plan book.
//
// The Lasna vault is the on-chain registry/escrow, but settlement needs
// state the vault does not carry: instalment schedule in wall-clock time,
// payments already settled by THIS agent, the subscriber's approved
// spending ceiling, and per-instalment tx evidence. The registry persists
// that state (JSON file in production, in-memory in tests) and enforces
// the plan lifecycle:
//
//   active <-> paused -> cancelled (terminal)
//   active -> completed (terminal, when the last instalment settles)
//
// "Approve a ceiling, pay per use" (BUILD-SPEC §9.2): at plan creation the
// subscriber approves ONE ceiling (amount x payments, the x402 `upto`
// pattern). The agent may then pay instalment-by-instalment, but never
// above the remaining ceiling, and every Permit2 signature it requests is
// capped at that instalment's exact input — approval is a ceiling, not a
// blank cheque. Only the subscriber (master key) creates/cancels plans or
// changes the ceiling; the agent wallet can only settle due instalments.
// ---------------------------------------------------------------------------

export type PlanStatus = "active" | "paused" | "completed" | "cancelled";
export type InstalmentStatus = "scheduled" | "settled" | "failed" | "pending_reconcile" | "cancelled";

export interface CeilingApproval {
  /** Total USDC (6dp) the subscriber approved for the whole plan. */
  ceilingUsdc: bigint;
  /** Token the payee receives (USDC Sepolia). */
  tokenOut: string;
  /** Permit2 spender the ceiling is approved for (Universal Router). */
  spender: string;
  permit2: true;
  approvedAt: number;
  expiresAt?: number;
}

export interface InstalmentRecord {
  index: number;
  dueAt: number;
  status: InstalmentStatus;
  swapTxHash?: string;
  payTxHash?: string;
  swapAmountOutUsdc?: bigint;
  amountUsdc?: bigint;
  settledAt?: number;
}

export interface LocalPlan {
  planId: string;
  onChainPlanId?: string;
  payer: string;
  /** Resolved payee address the subscriber approved. Settlement re-resolves
   *  `payeeName` and refuses to pay if resolution no longer matches this. */
  payee: string;
  payeeName: string | null;
  amountUsdc: bigint;
  tokenSymbol: string;
  intervalSeconds: number;
  payments: number;
  paymentsDone: number;
  status: PlanStatus;
  createdAt: number;
  nextDueAt: number | null;
  lastSettledAt: number | null;
  ceiling: CeilingApproval;
  spentUsdc: bigint;
  tokenIn: string;
  amountInPerInstalment: bigint;
  instalments: InstalmentRecord[];
  /**
   * Hedera leg evidence for this plan (HSS trigger schedule ref +
   * errors). Absent when the Hedera leg is disabled; scheduling
   * failures are recorded here and never block plan creation.
   */
  hedera?: HederaRecord;
}

export type PlanRegistryCode =
  | "INVALID_PLAN"
  | "CEILING_TOO_LOW"
  | "CEILING_EXPIRED"
  | "DUPLICATE_PLAN"
  | "PLAN_NOT_FOUND"
  | "INVALID_TRANSITION"
  | "INSTALMENT_OUT_OF_ORDER"
  | "INSTALMENT_ALREADY_SETTLED"
  | "CEILING_EXCEEDED"
  | "AMOUNT_EXCEEDS_INSTALMENT";

export class PlanRegistryError extends Error {
  code: PlanRegistryCode;
  constructor(code: PlanRegistryCode, message: string) {
    super(message);
    this.name = "PlanRegistryError";
    this.code = code;
  }
}

/** Build the subscriber's ceiling approval for a plan (amount x payments). */
export function approveCeiling(args: {
  amountUsdc: bigint;
  payments: number;
  tokenOut: string;
  spender: string;
  approvedAt: number;
  expiresAt?: number;
}): CeilingApproval {
  return {
    ceilingUsdc: args.amountUsdc * BigInt(args.payments),
    tokenOut: args.tokenOut,
    spender: args.spender,
    permit2: true,
    approvedAt: args.approvedAt,
    expiresAt: args.expiresAt,
  };
}

/** Wall-clock instalment schedule: first due = firstDueAt ?? createdAt + interval. */
export function buildSchedule(args: {
  createdAt: number;
  intervalSeconds: number;
  payments: number;
  firstDueAt?: number;
}): InstalmentRecord[] {
  const first = args.firstDueAt ?? args.createdAt + args.intervalSeconds * 1000;
  const out: InstalmentRecord[] = [];
  for (let i = 0; i < args.payments; i++) {
    out.push({ index: i, dueAt: first + i * args.intervalSeconds * 1000, status: "scheduled" });
  }
  return out;
}

export interface PlanStore {
  load(): LocalPlan[];
  save(plans: LocalPlan[]): void;
}

function serializePlan(p: LocalPlan): Record<string, unknown> {
  return {
    ...p,
    amountUsdc: p.amountUsdc.toString(),
    spentUsdc: p.spentUsdc.toString(),
    amountInPerInstalment: p.amountInPerInstalment.toString(),
    ceiling: { ...p.ceiling, ceilingUsdc: p.ceiling.ceilingUsdc.toString() },
    instalments: p.instalments.map((i) => ({
      ...i,
      swapAmountOutUsdc: i.swapAmountOutUsdc?.toString(),
      amountUsdc: i.amountUsdc?.toString(),
    })),
  };
}

function deserializePlan(raw: any): LocalPlan {
  return {
    ...raw,
    amountUsdc: BigInt(raw.amountUsdc),
    spentUsdc: BigInt(raw.spentUsdc),
    amountInPerInstalment: BigInt(raw.amountInPerInstalment),
    ceiling: { ...raw.ceiling, ceilingUsdc: BigInt(raw.ceiling.ceilingUsdc) },
    instalments: (raw.instalments ?? []).map((i: any) => ({
      ...i,
      swapAmountOutUsdc: i.swapAmountOutUsdc != null ? BigInt(i.swapAmountOutUsdc) : undefined,
      amountUsdc: i.amountUsdc != null ? BigInt(i.amountUsdc) : undefined,
    })),
  };
}

export function serializePlans(plans: LocalPlan[]): string {
  return JSON.stringify(plans.map(serializePlan), null, 2);
}

export function deserializePlans(json: string): LocalPlan[] {
  const parsed = JSON.parse(json);
  if (!Array.isArray(parsed)) throw new PlanRegistryError("INVALID_PLAN", "plan store content is not an array");
  return parsed.map(deserializePlan);
}

/** In-memory store that round-trips through JSON, so tests exercise persistence honestly. */
export class InMemoryPlanStore implements PlanStore {
  private json = "[]";
  load(): LocalPlan[] {
    return deserializePlans(this.json);
  }
  save(plans: LocalPlan[]): void {
    this.json = serializePlans(plans);
  }
}

/** JSON-file store (the agent's durable plan book; gitignored state file). */
export class FilePlanStore implements PlanStore {
  constructor(private path: string) {}
  load(): LocalPlan[] {
    if (!existsSync(this.path)) return [];
    const text = readFileSync(this.path, "utf8").trim();
    if (!text) return [];
    return deserializePlans(text);
  }
  save(plans: LocalPlan[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, serializePlans(plans) + "\n", "utf8");
  }
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export class PlanRegistry {
  private plans: LocalPlan[];
  private now: () => number;
  private idGen: () => string;

  constructor(
    private store: PlanStore,
    opts: { now?: () => number; idGen?: () => string } = {},
  ) {
    this.plans = store.load();
    this.now = opts.now ?? Date.now;
    this.idGen = opts.idGen ?? (() => `plan-${randomUUID()}`);
  }

  private persist(): void {
    this.store.save(this.plans);
  }

  private mustGet(planId: string): LocalPlan {
    const plan = this.plans.find((p) => p.planId === planId);
    if (!plan) throw new PlanRegistryError("PLAN_NOT_FOUND", `plan ${planId} not found`);
    return plan;
  }

  /** Remaining approved ceiling (ceiling - spent). */
  remainingCeiling(plan: LocalPlan): bigint {
    return plan.ceiling.ceilingUsdc - plan.spentUsdc;
  }

  createPlan(args: {
    intent: ParsedIntent;
    resolvedPayee: string;
    payer: string;
    ceiling: CeilingApproval;
    tokenIn: string;
    amountInPerInstalment: bigint;
    /** USDC denomination; defaults to intent.amountWei for USDC intents. */
    amountUsdc?: bigint;
    planId?: string;
    onChainPlanId?: string;
    firstDueAt?: number;
  }): LocalPlan {
    const now = this.now();
    const amountUsdc =
      args.amountUsdc ?? (args.intent.tokenSymbol === "USDC" ? args.intent.amountWei : undefined);
    if (amountUsdc === undefined) {
      throw new PlanRegistryError(
        "INVALID_PLAN",
        `intent token ${args.intent.tokenSymbol} is not USDC — an explicit USDC denomination is required (plans pay USDC)`,
      );
    }
    if (amountUsdc <= 0n) throw new PlanRegistryError("INVALID_PLAN", "instalment amount must be > 0");
    if (!Number.isInteger(args.intent.payments) || args.intent.payments <= 0) {
      throw new PlanRegistryError("INVALID_PLAN", "payments must be a positive integer");
    }
    if (!ADDRESS_RE.test(args.resolvedPayee)) {
      throw new PlanRegistryError("INVALID_PLAN", `resolved payee is not an address: ${args.resolvedPayee}`);
    }
    if (!ADDRESS_RE.test(args.payer)) {
      throw new PlanRegistryError("INVALID_PLAN", `payer is not an address: ${args.payer}`);
    }
    const total = amountUsdc * BigInt(args.intent.payments);
    if (args.ceiling.ceilingUsdc < total) {
      throw new PlanRegistryError(
        "CEILING_TOO_LOW",
        `approved ceiling ${args.ceiling.ceilingUsdc} is below plan total ${total} (amount x payments) — the subscriber must approve the full ceiling first`,
      );
    }
    if (args.ceiling.expiresAt !== undefined && args.ceiling.expiresAt <= now) {
      throw new PlanRegistryError("CEILING_EXPIRED", "ceiling approval is already expired");
    }
    const duplicate = this.plans.find(
      (p) =>
        (p.status === "active" || p.status === "paused") &&
        p.payer.toLowerCase() === args.payer.toLowerCase() &&
        p.payee.toLowerCase() === args.resolvedPayee.toLowerCase() &&
        p.amountUsdc === amountUsdc &&
        p.intervalSeconds === args.intent.intervalSeconds,
    );
    if (duplicate) {
      throw new PlanRegistryError("DUPLICATE_PLAN", `an active plan already covers this subscription: ${duplicate.planId}`);
    }

    const instalments = buildSchedule({
      createdAt: now,
      intervalSeconds: args.intent.intervalSeconds,
      payments: args.intent.payments,
      firstDueAt: args.firstDueAt,
    });
    const plan: LocalPlan = {
      planId: args.planId ?? this.idGen(),
      onChainPlanId: args.onChainPlanId,
      payer: args.payer,
      payee: args.resolvedPayee,
      payeeName: args.intent.payeeName,
      amountUsdc,
      tokenSymbol: args.intent.tokenSymbol,
      intervalSeconds: args.intent.intervalSeconds,
      payments: args.intent.payments,
      paymentsDone: 0,
      status: "active",
      createdAt: now,
      nextDueAt: instalments[0]?.dueAt ?? null,
      lastSettledAt: null,
      ceiling: args.ceiling,
      spentUsdc: 0n,
      tokenIn: args.tokenIn,
      amountInPerInstalment: args.amountInPerInstalment,
      instalments,
    };
    this.plans.push(plan);
    this.persist();
    return deserializePlan(serializePlan(plan));
  }

  listPlans(filter: { status?: PlanStatus; payer?: string } = {}): LocalPlan[] {
    return this.plans
      .filter((p) => (filter.status ? p.status === filter.status : true))
      .filter((p) => (filter.payer ? p.payer.toLowerCase() === filter.payer.toLowerCase() : true))
      .map((p) => deserializePlan(serializePlan(p)));
  }

  getPlan(planId: string): LocalPlan | null {
    const plan = this.plans.find((p) => p.planId === planId);
    return plan ? deserializePlan(serializePlan(plan)) : null;
  }

  private transition(planId: string, from: PlanStatus[], to: PlanStatus, verb: string): LocalPlan {
    const plan = this.mustGet(planId);
    if (!from.includes(plan.status)) {
      throw new PlanRegistryError(
        "INVALID_TRANSITION",
        `cannot ${verb} plan ${planId} in status ${plan.status} (allowed from: ${from.join(", ")})`,
      );
    }
    plan.status = to;
    this.persist();
    return deserializePlan(serializePlan(plan));
  }

  pausePlan(planId: string): LocalPlan {
    return this.transition(planId, ["active"], "paused", "pause");
  }

  resumePlan(planId: string): LocalPlan {
    return this.transition(planId, ["paused"], "active", "resume");
  }

  cancelPlan(planId: string): LocalPlan {
    const plan = this.transition(planId, ["active", "paused"], "cancelled", "cancel");
    const stored = this.mustGet(planId);
    stored.nextDueAt = null;
    for (const inst of stored.instalments) {
      if (inst.status === "scheduled" || inst.status === "failed") inst.status = "cancelled";
    }
    this.persist();
    return deserializePlan(serializePlan(stored));
  }

  /**
   * Instalments due at `nowMs` on active plans (paused/cancelled/completed
   * excluded). The due instalment is always the one at `paymentsDone` —
   * instalments settle strictly in order, so a `failed` or
   * `pending_reconcile` instalment stays due for its retry (the executor
   * reconciles before re-paying) instead of the watcher skipping ahead to
   * a later instalment it must never settle out of order.
   */
  dueInstalments(nowMs: number = this.now()): { plan: LocalPlan; instalment: InstalmentRecord }[] {
    const out: { plan: LocalPlan; instalment: InstalmentRecord }[] = [];
    for (const plan of this.plans) {
      if (plan.status !== "active") continue;
      if (plan.nextDueAt === null || plan.nextDueAt > nowMs) continue;
      const next = plan.instalments.find((i) => i.index === plan.paymentsDone);
      if (!next) continue;
      if (next.status === "settled" || next.status === "cancelled") continue;
      out.push({
        plan: deserializePlan(serializePlan(plan)),
        instalment: { ...next },
      });
    }
    return out;
  }

  /** USDC settled across all plans since `sinceMs` (daily-cap ledger input). */
  spentSince(sinceMs: number): bigint {
    let total = 0n;
    for (const plan of this.plans) {
      for (const inst of plan.instalments) {
        if (inst.status === "settled" && inst.settledAt !== undefined && inst.settledAt >= sinceMs) {
          total += inst.amountUsdc ?? 0n;
        }
      }
    }
    return total;
  }

  /**
   * Record a settled instalment: advances paymentsDone, spends against the
   * ceiling, moves nextDueAt to the following instalment, and completes
   * the plan after the last one. Idempotent for the same payTxHash (a
   * reconcile replay never double-counts); a different hash for an already
   * settled instalment is an error, never an overwrite.
   */
  recordSettlement(
    planId: string,
    outcome: { instalmentIndex: number; swapTxHash: string; payTxHash: string; amountUsdc: bigint; settledAt?: number },
  ): LocalPlan {
    const plan = this.mustGet(planId);
    const inst = plan.instalments[outcome.instalmentIndex];
    if (!inst) {
      throw new PlanRegistryError("INSTALMENT_OUT_OF_ORDER", `plan ${planId} has no instalment ${outcome.instalmentIndex}`);
    }
    if (inst.status === "settled") {
      if (inst.payTxHash === outcome.payTxHash) return deserializePlan(serializePlan(plan));
      throw new PlanRegistryError(
        "INSTALMENT_ALREADY_SETTLED",
        `instalment ${outcome.instalmentIndex} of plan ${planId} already settled with pay tx ${inst.payTxHash} — refusing to record a second payment`,
      );
    }
    if (plan.status !== "active") {
      throw new PlanRegistryError("INVALID_TRANSITION", `cannot settle instalment of plan ${planId} in status ${plan.status}`);
    }
    if (outcome.instalmentIndex !== plan.paymentsDone) {
      throw new PlanRegistryError(
        "INSTALMENT_OUT_OF_ORDER",
        `instalment ${outcome.instalmentIndex} is not next (paymentsDone=${plan.paymentsDone}) — instalments settle in order`,
      );
    }
    if (outcome.amountUsdc > plan.amountUsdc) {
      throw new PlanRegistryError(
        "AMOUNT_EXCEEDS_INSTALMENT",
        `settled amount ${outcome.amountUsdc} exceeds instalment amount ${plan.amountUsdc}`,
      );
    }
    if (plan.spentUsdc + outcome.amountUsdc > plan.ceiling.ceilingUsdc) {
      throw new PlanRegistryError(
        "CEILING_EXCEEDED",
        `settling ${outcome.amountUsdc} would exceed the approved ceiling ${plan.ceiling.ceilingUsdc} (spent ${plan.spentUsdc})`,
      );
    }
    const settledAt = outcome.settledAt ?? this.now();
    inst.status = "settled";
    inst.swapTxHash = outcome.swapTxHash;
    inst.payTxHash = outcome.payTxHash;
    inst.amountUsdc = outcome.amountUsdc;
    inst.settledAt = settledAt;
    plan.paymentsDone += 1;
    plan.spentUsdc += outcome.amountUsdc;
    plan.lastSettledAt = settledAt;
    const next = plan.instalments.find((i) => i.status === "scheduled");
    plan.nextDueAt = next ? next.dueAt : null;
    if (plan.paymentsDone >= plan.payments) plan.status = "completed";
    this.persist();
    return deserializePlan(serializePlan(plan));
  }

  /**
   * Record Hedera leg evidence on a plan (HSS trigger schedule ref,
   * errors). Merges into any existing record — a later re-schedule
   * replaces the schedule ref while keeping the error history.
   */
  recordHederaSchedule(planId: string, hedera: HederaRecord): LocalPlan {
    const plan = this.mustGet(planId);
    plan.hedera = mergeHederaRecord(plan.hedera, hedera);
    this.persist();
    return deserializePlan(serializePlan(plan));
  }

  /** Record a failed / pending-reconcile instalment attempt without advancing the plan. */
  recordInstalmentFailure(
    planId: string,
    outcome: {
      instalmentIndex: number;
      status: "failed" | "pending_reconcile";
      swapTxHash?: string;
      payTxHash?: string;
      swapAmountOutUsdc?: bigint;
    },
  ): LocalPlan {
    const plan = this.mustGet(planId);
    const inst = plan.instalments[outcome.instalmentIndex];
    if (!inst) {
      throw new PlanRegistryError("INSTALMENT_OUT_OF_ORDER", `plan ${planId} has no instalment ${outcome.instalmentIndex}`);
    }
    if (inst.status === "settled") {
      throw new PlanRegistryError("INSTALMENT_ALREADY_SETTLED", `instalment ${outcome.instalmentIndex} of plan ${planId} is settled`);
    }
    inst.status = outcome.status;
    if (outcome.swapTxHash) inst.swapTxHash = outcome.swapTxHash;
    if (outcome.payTxHash) inst.payTxHash = outcome.payTxHash;
    if (outcome.swapAmountOutUsdc !== undefined) inst.swapAmountOutUsdc = outcome.swapAmountOutUsdc;
    this.persist();
    return deserializePlan(serializePlan(plan));
  }
}
