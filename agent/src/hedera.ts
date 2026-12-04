// SetPay Agent — Hedera leg (Smartest DeFi Agent track).
//
// Hedera holds two load-bearing roles in the agent's decision loop, plus a
// third that is code-ready and gated on testnet funding:
//
// 1. HSS Schedule Service (HIP-1215) is the instalment trigger. The
//    InstalmentTrigger contract (0x301c…D567 / 0.0.11730879) calls
//    `scheduleCall` on the HSS system contract 0x16b; Hedera executes the
//    scheduled `ping()` at the due second with the contract as payer —
//    the due-time is held on-chain, no off-chain keeper remembers it.
//    The agent schedules instalment 0's trigger at plan creation and
//    reacts to the due event with its guardrailed Sepolia settlement.
// 2. HCS is the public decision audit trail. EVERY instalment decision —
//    executed or guardrail-refused — is published as one consensus
//    message on topic 0.0.11730908 carrying the plan, the guardrail
//    outcome, the Uniswap routing/price-impact, the Sepolia tx hashes
//    and the settlement result hash, so a refusal is as auditable as a
//    payment.
// 3. HTS receipt token (SPRC, 0.0.11732424): one receipt-token transfer
//    per completed settlement (5 USDC → 500 units = 5.00 SPRC). The
//    token was created 5 Dec 2026 after the faucet top-up; the transfer
//    stays env-gated — with no token id configured it returns a typed
//    "not-configured" result and touches no network.
//
// Failure isolation is the contract of this module: a Hedera failure
// NEVER blocks or reverses a Sepolia settlement. Every public entry
// point catches its own errors, logs them as structured events, and
// returns a HederaRecord whose `errors` list states what failed — the
// caller records that on the settlement/plan record and moves on.
//
// All network clients are injected (HederaEvmClient / HederaSdkClient),
// matching the codebase's test style: unit tests run with fakes and no
// network. The real factories (ethers over Hashio JSON-RPC for the EVM
// leg, @hiero-ledger/sdk for HCS/HTS) live at the bottom of this file
// and are only constructed by the CLI when SETPAY_HEDERA=1.

import { ethers } from "ethers";
import {
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  Status,
  TopicMessageSubmitTransaction,
  TransferTransaction,
} from "@hiero-ledger/sdk";

// ---------------------------------------------------------------------------
// Network constants (Hedera testnet, proven in the 5 Dec spike —
// docs/HEDERA-SPIKE.md). All values are testnet-only.
// ---------------------------------------------------------------------------

export const HEDERA_CHAIN_ID = 296;
export const HEDERA_HASHIO_RPC = "https://testnet.hashio.io/api";
export const HEDERA_MIRROR = "https://testnet.mirrornode.hedera.com";
export const HEDERA_OPERATOR_ID = "0.0.11716800";
export const HEDERA_OPERATOR_EVM = "0xDa73D520b61D41629ae133F4cf0C1d563eD85123";
/** InstalmentTrigger V2 (owner + HTS-precompile withdraw, owner-only
 * scheduling): schedules ping() via HSS scheduleCall (HIP-1215).
 * Deployed 5 Dec 2026, tx 0xcbfd2787…; withdraw proven live
 * (tx 0x0202bc5b…, 2.0 → 1.5 HBAR). The V1 spike contract
 * 0x301c…D567 (0.0.11730879) remains as spike evidence only. */
export const HEDERA_TRIGGER_CONTRACT = "0xaBA7e25Cf4511064B150c29850E44dB3d95C2a22";
export const HEDERA_TRIGGER_CONTRACT_ID = "0.0.11732472";
/** HCS decision-audit topic (admin + submit key = operator). */
export const HEDERA_AUDIT_TOPIC_ID = "0.0.11730908";
/** SPRC receipt token (HTS): created 5 Dec 2026, tx
 * 0.0.11716800@1796407211.343600789; payee associated + 2,500 units
 * (25.00 SPRC) transferred, mirror-verified. */
export const HEDERA_RECEIPT_TOKEN_ID = "0.0.11732424";
/** Hedera payee account created in the spike; receives SPRC receipts. */
export const HEDERA_PAYEE_ACCOUNT_ID = "0.0.11730938";

/** Gas limit for the scheduled ping() execution (spike-proven). */
export const HSS_PING_GAS_LIMIT = 200_000n;
/**
 * Measured schedule-create economics (spike tx 0x4b35d26e…, mirror-node
 * charged fee): scheduleInstalment consumes 1,460,357 gas and the
 * operator fee was 2.5702 HBAR. Hashio's upfront intrinsic check needs
 * balance >= gasLimit x gasPrice (~3.06 HBAR at the 5 Dec gas price),
 * so scheduling requires this minimum operator balance; below it the
 * trigger records the blocker instead of attempting a doomed send.
 * Execution itself is paid by the trigger contract (~0.12 HBAR).
 */
export const HSS_SCHEDULE_CREATE_FEE_HBAR = 2.5702;
export const HSS_SCHEDULE_MIN_BALANCE_HBAR = 3.1;
/** A trigger is never scheduled closer than this to now (HSS needs a future second). */
export const HSS_MIN_LEAD_SECONDS = 120;
/**
 * Guard bound: triggers further out than this are recorded as
 * out-of-window instead of scheduled. The real gate is the on-chain
 * hasScheduleCapacity check at the target second; weekly instalments
 * sit far inside this bound.
 */
export const HSS_MAX_WINDOW_SECONDS = 62 * 24 * 3600;
/** Capacity probes: jitter forward a few seconds per probe (HIP-1215 pattern). */
export const HSS_CAPACITY_PROBES = 120;

export const hashscanTx = (id: string) => `https://hashscan.io/testnet/transaction/${id}`;
export const hashscanSchedule = (id: string) => `https://hashscan.io/testnet/schedule/${id}`;
export const hashscanTopic = (id: string) => `https://hashscan.io/testnet/topic/${id}`;
export const hashscanContract = (id: string) => `https://hashscan.io/testnet/contract/${id}`;

// ---------------------------------------------------------------------------
// Records + injected clients
// ---------------------------------------------------------------------------

/**
 * Hedera evidence attached to a settlement or plan record. Every field is
 * optional because every Hedera step may legitimately be absent (leg
 * disabled, capacity missing, token not configured) — `errors` states
 * why, in plain language, instead of the step silently vanishing.
 */
export interface HederaRecord {
  /** EVM tx hash of the scheduleInstalment call that created the schedule. */
  scheduleTx?: string;
  /** Hedera schedule id, e.g. "0.0.11730884". */
  scheduleId?: string;
  /** Scheduled execution second (unix seconds). */
  scheduleExpirySecond?: number;
  /** HCS submit transaction id, e.g. "0.0.11716800@1796399794.541371948". */
  hcsTx?: string;
  /** HCS topic sequence number of the audit message. */
  hcsSequence?: string;
  /** HTS receipt-token transfer tx id (only once the token exists). */
  receiptTx?: string;
  /** "transferred" | "not-configured" | "failed" — stated, never implied. */
  receiptStatus?: string;
  errors: string[];
}

/** EVM-side client for the InstalmentTrigger contract (real: ethers/Hashio). */
export interface HederaEvmClient {
  /** HSS capacity probe at a candidate execution second. */
  hasCapacity(expirySecond: bigint, gasLimit: bigint): Promise<boolean>;
  /** scheduleInstalment(): create the HSS schedule; resolves with its identity. */
  scheduleInstalment(
    expirySecond: bigint,
    gasLimit: bigint,
  ): Promise<{ txHash: string; scheduleAddress: string; scheduleId: string }>;
  /** Executed-trigger counter (proof the schedule fired). */
  dueCount(): Promise<bigint>;
  lastDueAt(): Promise<bigint>;
  /** Operator HBAR balance for the schedule preflight (optional; fakes may omit). */
  balanceHbar?: () => Promise<number>;
}

/** SDK-side client for HCS + HTS (real: @hiero-ledger/sdk). */
export interface HederaSdkClient {
  /** Publish one audit message; resolves with tx id + topic sequence. */
  publishAudit(topicId: string, message: string): Promise<{ txId: string; sequenceNumber: string }>;
  /** Transfer receipt-token units operator -> payee account. */
  transferReceiptToken(args: {
    tokenId: string;
    fromAccountId: string;
    toAccountId: string;
    units: number;
    memo: string;
  }): Promise<{ txId: string }>;
  /** Operator balance in HBAR (mirror read). */
  operatorBalanceHbar(): Promise<number>;
}

export interface HederaDeps {
  evm: HederaEvmClient;
  sdk: HederaSdkClient;
  topicId: string;
  operatorId: string;
  payeeAccountId: string;
  /** SPRC token id; unset = receipt transfers disabled (typed not-configured). */
  receiptTokenId?: string;
  log?: (event: Record<string, unknown>) => void;
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Audit message (HCS) — one JSON record per instalment decision
// ---------------------------------------------------------------------------

export interface HederaAuditInput {
  planId: string;
  instalmentIndex: number;
  outcome: "COMPLETED" | "GUARDRAIL_REFUSED";
  /** Instalment amount, USDC 6dp as a decimal string. */
  amountUsdc: string;
  payee: string;
  payeeName?: string | null;
  resolvedVia?: string;
  /** Guardrail code on refusal (e.g. DAILY_CAP); absent on completion. */
  guardrailCode?: string;
  guardrailReason?: string;
  routing?: string;
  priceImpact?: number;
  wrapTxHash?: string;
  swapTxHash?: string;
  payTxHash?: string;
  resultHash?: string;
  /** HSS schedule that triggered (or will trigger) this plan's instalments. */
  scheduleId?: string;
  payeeBalanceBeforeUsdc?: string;
  payeeBalanceAfterUsdc?: string;
  /** Decision time, unix ms. */
  decidedAt: number;
}

/**
 * The canonical audit message. Field order is fixed so the message a
 * judge reads back from the mirror node is byte-stable for a given
 * decision. Refusals carry the guardrail code + reason and no payment
 * hashes — a blocked payment leaves the same public trail as a settled
 * one, which is the point of the audit leg.
 */
export function buildAuditMessage(input: HederaAuditInput): string {
  const executed = input.outcome === "COMPLETED";
  const record = {
    app: "SetPay Agent",
    type: "INSTALMENT_DECISION",
    version: 2,
    plan: {
      planId: input.planId,
      instalmentIndex: input.instalmentIndex,
      amountUsdc: input.amountUsdc,
      payeeName: input.payeeName ?? null,
      payee: input.payee,
      resolvedVia: input.resolvedVia ?? null,
    },
    trigger: {
      service: "HSS HIP-1215 scheduleCall",
      hederaScheduleId: input.scheduleId ?? null,
    },
    decision: executed ? "EXECUTE" : "REFUSE",
    guardrails: executed
      ? { outcome: "PASS" }
      : { outcome: "REFUSED", code: input.guardrailCode ?? "UNKNOWN", reason: input.guardrailReason ?? null },
    // Settlement evidence is included whenever a swap landed — including
    // a post-swap refusal (e.g. pre-pay re-check), where the swap hash is
    // part of the decision record. A phase-1 refusal has no swap and
    // carries settlement: null.
    settlement:
      executed || input.swapTxHash
        ? {
            chain: "Sepolia 11155111",
            routing: input.routing ?? null,
            priceImpact: input.priceImpact ?? null,
            wrapTx: input.wrapTxHash ?? null,
            swapTx: input.swapTxHash ?? null,
            payTx: input.payTxHash ?? null,
            resultHash: input.resultHash ?? null,
            payeeBalanceBeforeUsdc: input.payeeBalanceBeforeUsdc ?? null,
            payeeBalanceAfterUsdc: input.payeeBalanceAfterUsdc ?? null,
          }
        : null,
    decidedAt: new Date(input.decidedAt).toISOString(),
  };
  return JSON.stringify(record);
}

// ---------------------------------------------------------------------------
// HSS trigger scheduling
// ---------------------------------------------------------------------------

export interface ScheduleTriggerResult {
  ok: boolean;
  record: HederaRecord;
  /** The execution second actually scheduled (after capacity jitter). */
  expirySecond?: number;
}

/**
 * Schedule the HSS instalment trigger for a due time.
 *
 * Target second = max(dueAt, now + HSS_MIN_LEAD_SECONDS): a plan created
 * --due-now still gets a real future trigger (~120 s out, the demo
 * pattern), and a weekly instalment schedules at its due second. The
 * target is probed with hasScheduleCapacity and jittered forward a few
 * seconds per probe until a second with capacity is found (HIP-1215
 * pattern, spike-proven). A due time beyond the window bound, or no
 * capacity in HSS_CAPACITY_PROBES probes, is recorded honestly in
 * `errors` and the caller continues — the watcher still settles on its
 * registry schedule; Hedera is the on-chain trigger + audit leg, never
 * a single point of failure for settlement.
 */
export async function scheduleInstalmentTrigger(args: {
  evm: HederaEvmClient;
  dueAtMs: number;
  nowMs?: number;
  gasLimit?: bigint;
  log?: (event: Record<string, unknown>) => void;
}): Promise<ScheduleTriggerResult> {
  const log = args.log ?? (() => {});
  const nowMs = args.nowMs ?? Date.now();
  const gasLimit = args.gasLimit ?? HSS_PING_GAS_LIMIT;
  const record: HederaRecord = { errors: [] };

  const nowSecond = Math.floor(nowMs / 1000);
  const dueSecond = Math.floor(args.dueAtMs / 1000);
  const target = Math.max(dueSecond, nowSecond + HSS_MIN_LEAD_SECONDS);

  if (target - nowSecond > HSS_MAX_WINDOW_SECONDS) {
    const reason = `due second ${target} is beyond the HSS scheduling window (${HSS_MAX_WINDOW_SECONDS}s ahead of now) — trigger not scheduled; watcher settles on the registry schedule`;
    record.errors.push(reason);
    log({ event: "hedera-schedule-out-of-window", dueAtMs: args.dueAtMs, targetSecond: target, reason });
    return { ok: false, record };
  }

  // Balance preflight: scheduleCall is gas-heavy (measured fee
  // 2.5702 HBAR; Hashio intrinsic check ~3.06 HBAR at current gas
  // price). Below the minimum, record the blocker honestly and do not
  // attempt a send that can only fail — the faucet top-up unblocks it.
  if (args.evm.balanceHbar) {
    try {
      const balance = await args.evm.balanceHbar();
      if (balance < HSS_SCHEDULE_MIN_BALANCE_HBAR) {
        const reason =
          `operator balance ${balance.toFixed(4)} HBAR is below the schedule-create minimum ${HSS_SCHEDULE_MIN_BALANCE_HBAR} HBAR ` +
          `(measured scheduleCall fee ${HSS_SCHEDULE_CREATE_FEE_HBAR} HBAR + Hashio intrinsic headroom) — trigger not scheduled; ` +
          `faucet top-up required (portal.hedera.com/faucet), then re-run hedera-schedule; watcher settles on the registry schedule meanwhile`;
        record.errors.push(reason);
        log({ event: "hedera-schedule-insufficient-balance", balanceHbar: balance, requiredHbar: HSS_SCHEDULE_MIN_BALANCE_HBAR, reason });
        return { ok: false, record };
      }
    } catch (err) {
      log({
        event: "hedera-schedule-preflight-unavailable",
        reason: err instanceof Error ? err.message : String(err),
      });
      // Preflight read failed: fall through and let the send decide.
    }
  }

  try {
    let expiry = target;
    let found = false;
    for (let probe = 0; probe < HSS_CAPACITY_PROBES; probe++) {
      if (await args.evm.hasCapacity(BigInt(expiry), gasLimit)) {
        found = true;
        break;
      }
      expiry += 1 + (probe % 3);
    }
    if (!found) {
      const reason = `no HSS schedule capacity found within ${HSS_CAPACITY_PROBES} probes from second ${target} — trigger not scheduled; watcher settles on the registry schedule`;
      record.errors.push(reason);
      log({ event: "hedera-schedule-no-capacity", targetSecond: target, reason });
      return { ok: false, record };
    }

    const scheduled = await args.evm.scheduleInstalment(BigInt(expiry), gasLimit);
    record.scheduleTx = scheduled.txHash;
    record.scheduleId = scheduled.scheduleId;
    record.scheduleExpirySecond = expiry;
    log({
      event: "hedera-schedule-created",
      scheduleId: scheduled.scheduleId,
      scheduleTx: scheduled.txHash,
      expirySecond: expiry,
      expiryIso: new Date(expiry * 1000).toISOString(),
      scheduleHashscan: hashscanSchedule(scheduled.scheduleId),
    });
    return { ok: true, record, expirySecond: expiry };
  } catch (err) {
    const reason = `HSS schedule failed: ${err instanceof Error ? err.message : String(err)}`;
    record.errors.push(reason);
    log({ event: "hedera-schedule-failed", reason });
    return { ok: false, record };
  }
}

// ---------------------------------------------------------------------------
// HTS receipt token (SPRC 0.0.11732424; env-gated, default ON)
// ---------------------------------------------------------------------------

export type ReceiptTransferResult =
  | { status: "transferred"; txId: string }
  | { status: "not-configured"; reason: string }
  | { status: "failed"; reason: string };

/**
 * Transfer SPRC receipt units for a completed settlement (1 unit = 0.01
 * SPRC at 2 decimals; a 5 USDC instalment receipts 500 units = 5.00).
 *
 * Fully implemented against the SDK client, but gated: with no token id
 * configured it returns the typed "not-configured" result WITHOUT any
 * network call. Token creation was a one-time, balance-guarded setup
 * step (hedera-spike/leg3b-token.mjs, run 5 Dec 2026 → 0.0.11732424).
 */
export async function transferReceiptToken(args: {
  sdk: HederaSdkClient;
  tokenId?: string;
  fromAccountId: string;
  toAccountId: string;
  amountUsdc: string;
  memo: string;
  log?: (event: Record<string, unknown>) => void;
}): Promise<ReceiptTransferResult> {
  const log = args.log ?? (() => {});
  if (!args.tokenId) {
    const reason =
      "no SPRC receipt token configured (HEDERA_RECEIPT_TOKEN_ID empty) — receipt transfer skipped";
    log({ event: "hedera-receipt-not-configured", reason });
    return { status: "not-configured", reason };
  }
  // USDC 6dp -> SPRC units at 2 decimals (5.000000 USDC -> 500 units).
  const units = Math.round(Number(args.amountUsdc) / 10_000);
  if (!Number.isFinite(units) || units <= 0) {
    const reason = `receipt units for amount ${args.amountUsdc} are not positive — transfer skipped`;
    log({ event: "hedera-receipt-failed", reason });
    return { status: "failed", reason };
  }
  try {
    const { txId } = await args.sdk.transferReceiptToken({
      tokenId: args.tokenId,
      fromAccountId: args.fromAccountId,
      toAccountId: args.toAccountId,
      units,
      memo: args.memo,
    });
    log({ event: "hedera-receipt-transferred", tokenId: args.tokenId, units, txId, txHashscan: hashscanTx(txId) });
    return { status: "transferred", txId };
  } catch (err) {
    const reason = `SPRC receipt transfer failed: ${err instanceof Error ? err.message : String(err)}`;
    log({ event: "hedera-receipt-failed", reason });
    return { status: "failed", reason };
  }
}

// ---------------------------------------------------------------------------
// Decision audit orchestration (the hook the executor calls)
// ---------------------------------------------------------------------------

export type HederaAuditHook = (input: HederaAuditInput) => Promise<HederaRecord>;

/**
 * Build the executor's audit hook. On every decision it publishes the
 * HCS audit message; on a completed settlement it also attempts the
 * SPRC receipt transfer (default token 0.0.11732424). Every
 * failure is caught, logged, and folded into the returned record's
 * `errors` — the hook itself never throws, so a Hedera outage can never
 * block, delay past its own call, or reverse a Sepolia settlement.
 */
export function createHederaAuditHook(deps: HederaDeps): HederaAuditHook {
  const log = deps.log ?? (() => {});
  return async (input: HederaAuditInput): Promise<HederaRecord> => {
    const record: HederaRecord = { errors: [] };
    if (input.scheduleId) record.scheduleId = input.scheduleId;

    try {
      const message = buildAuditMessage(input);
      const published = await deps.sdk.publishAudit(deps.topicId, message);
      record.hcsTx = published.txId;
      record.hcsSequence = published.sequenceNumber;
      log({
        event: "hedera-audit-published",
        planId: input.planId,
        instalmentIndex: input.instalmentIndex,
        outcome: input.outcome,
        topicId: deps.topicId,
        hcsSequence: published.sequenceNumber,
        hcsTx: published.txId,
        txHashscan: hashscanTx(published.txId),
        topicHashscan: hashscanTopic(deps.topicId),
        messageBytes: Buffer.byteLength(message),
      });
    } catch (err) {
      const reason = `HCS audit publish failed: ${err instanceof Error ? err.message : String(err)}`;
      record.errors.push(reason);
      log({
        event: "hedera-audit-failed",
        planId: input.planId,
        instalmentIndex: input.instalmentIndex,
        outcome: input.outcome,
        reason,
      });
    }

    if (input.outcome === "COMPLETED") {
      const receipt = await transferReceiptToken({
        sdk: deps.sdk,
        tokenId: deps.receiptTokenId,
        fromAccountId: deps.operatorId,
        toAccountId: deps.payeeAccountId,
        amountUsdc: input.amountUsdc,
        memo: `SetPay instalment receipt: plan ${input.planId} instalment ${input.instalmentIndex}, ${input.amountUsdc} USDC (6dp) settled on Sepolia`,
        log,
      });
      record.receiptStatus = receipt.status;
      if (receipt.status === "transferred") record.receiptTx = receipt.txId;
      if (receipt.status === "failed") record.errors.push(receipt.reason);
      // "not-configured" is an honest state, not an error: it is carried
      // in receiptStatus and stated in the README, not in errors[].
    }

    return record;
  };
}

/** Merge a fresh Hedera result into an existing record (append errors). */
export function mergeHederaRecord(existing: HederaRecord | undefined, next: HederaRecord): HederaRecord {
  const merged: HederaRecord = { ...(existing ?? { errors: [] }), ...next };
  merged.errors = [...(existing?.errors ?? []), ...next.errors];
  return merged;
}

// ---------------------------------------------------------------------------
// Status reads (mirror node + contract) — CLI hedera-status
// ---------------------------------------------------------------------------

export interface HederaStatus {
  operatorId: string;
  operatorHbar: number;
  contractId: string;
  contractAddress: string;
  contractHbar: number;
  dueCount: string;
  lastDueAt: string;
  topicId: string;
  topicMessages: number;
  latestSequence: number | null;
  receiptTokenId: string | null;
  receiptStatus: string;
}

/** Read the live Hedera leg state. Mirror failures surface as errors, not silence. */
export async function readHederaStatus(args: {
  evm: HederaEvmClient;
  mirrorBase?: string;
  receiptTokenId?: string;
  fetchFn?: typeof fetch;
}): Promise<HederaStatus> {
  const mirrorBase = args.mirrorBase ?? HEDERA_MIRROR;
  const doFetch = args.fetchFn ?? fetch;
  const mirrorGet = async (path: string): Promise<any> => {
    const res = await doFetch(`${mirrorBase}/api/v1${path}`);
    if (!res.ok) throw new Error(`mirror ${path} -> HTTP ${res.status}`);
    return res.json();
  };
  const [operator, contract, messages, dueCount, lastDueAt] = await Promise.all([
    mirrorGet(`/accounts/${HEDERA_OPERATOR_ID}`),
    mirrorGet(`/accounts/${HEDERA_TRIGGER_CONTRACT_ID}`),
    mirrorGet(`/topics/${HEDERA_AUDIT_TOPIC_ID}/messages?limit=100&order=desc`),
    args.evm.dueCount(),
    args.evm.lastDueAt(),
  ]);
  const msgs: any[] = messages.messages ?? [];
  return {
    operatorId: HEDERA_OPERATOR_ID,
    operatorHbar: (operator.balance?.balance ?? 0) / 1e8,
    contractId: HEDERA_TRIGGER_CONTRACT_ID,
    contractAddress: HEDERA_TRIGGER_CONTRACT,
    contractHbar: (contract.balance?.balance ?? 0) / 1e8,
    dueCount: dueCount.toString(),
    lastDueAt: lastDueAt.toString(),
    topicId: HEDERA_AUDIT_TOPIC_ID,
    topicMessages: msgs.length,
    latestSequence: msgs.length ? Number(msgs[0].sequence_number) : null,
    receiptTokenId: args.receiptTokenId ?? null,
    receiptStatus: args.receiptTokenId
      ? "configured"
      : "not-configured (no SPRC token id configured)",
  };
}

/** Read one HCS audit message back from the mirror node (judge-visible surface). */
export async function readAuditMessage(args: {
  topicId: string;
  sequence: string;
  mirrorBase?: string;
  fetchFn?: typeof fetch;
}): Promise<{ consensusTimestamp: string; message: any; raw: string }> {
  const mirrorBase = args.mirrorBase ?? HEDERA_MIRROR;
  const doFetch = args.fetchFn ?? fetch;
  const res = await doFetch(
    `${mirrorBase}/api/v1/topics/${args.topicId}/messages/${args.sequence}`,
  );
  if (!res.ok) throw new Error(`mirror topic message ${args.topicId}/${args.sequence} -> HTTP ${res.status}`);
  const body: any = await res.json();
  const raw = Buffer.from(body.message, "base64").toString("utf8");
  return { consensusTimestamp: body.consensus_timestamp, message: JSON.parse(raw), raw };
}

/**
 * Find a schedule's execution evidence on the mirror node: the schedule
 * entity (executed_timestamp) plus the contract-result row at/after the
 * scheduled second. Returns nulls honestly when not yet executed.
 */
export async function readScheduleExecution(args: {
  scheduleId: string;
  expirySecond: number;
  mirrorBase?: string;
  fetchFn?: typeof fetch;
}): Promise<{
  executedTimestamp: string | null;
  executionTxId: string | null;
  executionTxHash: string | null;
  executionResult: string | null;
  executionHashscan: string | null;
}> {
  const mirrorBase = args.mirrorBase ?? HEDERA_MIRROR;
  const doFetch = args.fetchFn ?? fetch;
  const get = async (path: string): Promise<any> => {
    const res = await doFetch(`${mirrorBase}/api/v1${path}`);
    if (!res.ok) throw new Error(`mirror ${path} -> HTTP ${res.status}`);
    return res.json();
  };
  const sched = await get(`/schedules/${args.scheduleId}`);
  const executedTimestamp: string | null = sched.executed_timestamp ?? null;
  let executionTxId: string | null = null;
  let executionTxHash: string | null = null;
  let executionResult: string | null = null;
  if (executedTimestamp) {
    const results = await get(`/contracts/${HEDERA_TRIGGER_CONTRACT_ID}/results?limit=10&order=desc`);
    const exec = (results.results ?? []).find(
      (r: any) => r.timestamp && Number(String(r.timestamp).split(".")[0]) >= args.expirySecond - 2,
    );
    if (exec) {
      executionTxHash = exec.hash ?? null;
      executionResult = exec.result ?? null;
      // Contract-result rows carry the EVM hash; the scheduled tx id is
      // recoverable from the transactions endpoint by hash.
      if (executionTxHash) {
        try {
          const tx = await get(`/transactions/${executionTxHash}`);
          executionTxId = tx.transactions?.[0]?.transaction_id ?? null;
        } catch {
          executionTxId = null;
        }
      }
    }
  }
  return {
    executedTimestamp,
    executionTxId,
    executionTxHash,
    executionResult,
    executionHashscan: executionTxId ? hashscanTx(executionTxId) : executionTxHash ? hashscanTx(executionTxHash) : null,
  };
}

// ---------------------------------------------------------------------------
// Env configuration
// ---------------------------------------------------------------------------

export interface HederaEnvConfig {
  enabled: boolean;
  topicId: string;
  operatorId: string;
  payeeAccountId: string;
  receiptTokenId?: string;
  contractAddress: string;
  rpcUrl: string;
  mirrorBase: string;
}

/**
 * SETPAY_HEDERA=1 enables the leg. Everything else has live-proven
 * testnet defaults, including the SPRC receipt token (0.0.11732424);
 * set HEDERA_RECEIPT_TOKEN_ID="" to disable receipt transfers.
 */
export function hederaConfigFromEnv(env: NodeJS.ProcessEnv = process.env): HederaEnvConfig {
  return {
    enabled: env.SETPAY_HEDERA === "1",
    topicId: env.HEDERA_AUDIT_TOPIC_ID ?? HEDERA_AUDIT_TOPIC_ID,
    operatorId: env.HEDERA_OPERATOR_ID ?? HEDERA_OPERATOR_ID,
    payeeAccountId: env.HEDERA_PAYEE_ACCOUNT_ID ?? HEDERA_PAYEE_ACCOUNT_ID,
    receiptTokenId: env.HEDERA_RECEIPT_TOKEN_ID === undefined ? HEDERA_RECEIPT_TOKEN_ID : env.HEDERA_RECEIPT_TOKEN_ID || undefined,
    contractAddress: env.HEDERA_TRIGGER_CONTRACT ?? HEDERA_TRIGGER_CONTRACT,
    rpcUrl: env.HEDERA_RPC ?? HEDERA_HASHIO_RPC,
    mirrorBase: env.HEDERA_MIRROR ?? HEDERA_MIRROR,
  };
}

// ---------------------------------------------------------------------------
// Real client factories (CLI only; never constructed in unit tests)
// ---------------------------------------------------------------------------

const TRIGGER_ABI = [
  "function scheduleInstalment(uint256 expirySecond, uint256 gasLimit) returns (address)",
  "function hasCapacity(uint256 expirySecond, uint256 gasLimit) view returns (bool)",
  "function dueCount() view returns (uint256)",
  "function lastDueAt() view returns (uint256)",
  "function lastSchedule() view returns (address)",
  "event ScheduleCreated(address indexed schedule, uint256 expirySecond, int64 responseCode)",
  "event InstalmentDue(uint256 indexed count, uint256 timestamp, address caller)",
] as const;

/** Derive the Hedera schedule id ("0.0.N") from its EVM long-zero address. */
export function scheduleIdFromAddress(address: string): string {
  return `0.0.${BigInt(address).toString()}`;
}

/**
 * Real EVM client: ethers v6 over Hashio JSON-RPC (chain 296). The
 * operator key is the agent operational key (same key controls the
 * Hedera EVM account) — passed in by the CLI from the key file, never
 * printed or committed.
 */
export function createEthersTriggerClient(args: {
  rpcUrl: string;
  privateKey: string;
  contractAddress: string;
}): HederaEvmClient {
  const provider = new ethers.JsonRpcProvider(args.rpcUrl, HEDERA_CHAIN_ID);
  const wallet = new ethers.Wallet(args.privateKey, provider);
  const contract = new ethers.Contract(args.contractAddress, TRIGGER_ABI as unknown as string[], wallet);
  return {
    async hasCapacity(expirySecond: bigint, gasLimit: bigint): Promise<boolean> {
      return Boolean(await contract.hasCapacity(expirySecond, gasLimit));
    },
    async scheduleInstalment(expirySecond: bigint, gasLimit: bigint) {
      // Tight gas overrides: Hashio's upfront intrinsic check requires
      // balance >= gasLimit x gasPrice, and ethers' default type-2
      // maxFee (~358 tinybar) nearly doubles that requirement vs the
      // network gas price (~188 tinybar). Send a legacy tx priced at
      // the network gas price with gasLimit = the raw estimate
      // (1,626,628 vs 1,460,357 measured consumption — headroom kept).
      const estimate = await contract.scheduleInstalment.estimateGas(expirySecond, gasLimit);
      const feeData = await provider.getFeeData();
      const overrides: Record<string, bigint> = { gasLimit: estimate };
      if (feeData.gasPrice) overrides.gasPrice = feeData.gasPrice;
      const tx = await contract.scheduleInstalment(expirySecond, gasLimit, overrides);
      const receipt = await tx.wait();
      let scheduleAddress: string | null = null;
      for (const log of receipt.logs) {
        try {
          const parsed = contract.interface.parseLog(log);
          if (parsed?.name === "ScheduleCreated") scheduleAddress = parsed.args.schedule as string;
        } catch {
          // not our event — keep scanning
        }
      }
      if (!scheduleAddress) scheduleAddress = (await contract.lastSchedule()) as string;
      return {
        txHash: tx.hash as string,
        scheduleAddress,
        scheduleId: scheduleIdFromAddress(scheduleAddress),
      };
    },
    async dueCount(): Promise<bigint> {
      return BigInt(await contract.dueCount());
    },
    async lastDueAt(): Promise<bigint> {
      return BigInt(await contract.lastDueAt());
    },
    async balanceHbar(): Promise<number> {
      const wei = await provider.getBalance(wallet.address);
      return Number(ethers.formatEther(wei));
    },
  };
}

/**
 * Real SDK client: @hiero-ledger/sdk against Hedera testnet. The client
 * is created once per CLI invocation; call close() when done.
 */
export function createSdkClient(args: {
  operatorId: string;
  privateKeyHex: string;
  mirrorBase?: string;
}): { client: HederaSdkClient; close: () => void } {
  const key = PrivateKey.fromStringECDSA(args.privateKeyHex.replace(/^0x/, ""));
  const operatorId = AccountId.fromString(args.operatorId);
  const sdkClient = Client.forTestnet().setOperator(operatorId, key);
  const mirrorBase = args.mirrorBase ?? HEDERA_MIRROR;

  const client: HederaSdkClient = {
    async publishAudit(topicId: string, message: string) {
      const response = await new TopicMessageSubmitTransaction()
        .setTopicId(topicId)
        .setMessage(message)
        .freezeWith(sdkClient)
        .sign(key)
        .then((tx) => tx.execute(sdkClient));
      const receipt = await response.getReceipt(sdkClient);
      if (receipt.status !== Status.Success) {
        throw new Error(`HCS submit status ${receipt.status.toString()}`);
      }
      if (receipt.topicSequenceNumber === null) {
        throw new Error("HCS submit receipt carries no topic sequence number");
      }
      return {
        txId: response.transactionId.toString(),
        sequenceNumber: receipt.topicSequenceNumber.toString(),
      };
    },
    async transferReceiptToken({ tokenId, fromAccountId, toAccountId, units, memo }) {
      const response = await new TransferTransaction()
        .addTokenTransfer(tokenId, AccountId.fromString(fromAccountId), -units)
        .addTokenTransfer(tokenId, AccountId.fromString(toAccountId), units)
        .setTransactionMemo(memo.slice(0, 100))
        .setMaxTransactionFee(new Hbar(2))
        .execute(sdkClient);
      const receipt = await response.getReceipt(sdkClient);
      if (receipt.status !== Status.Success) {
        throw new Error(`SPRC transfer status ${receipt.status.toString()}`);
      }
      return { txId: response.transactionId.toString() };
    },
    async operatorBalanceHbar(): Promise<number> {
      const res = await fetch(`${mirrorBase}/api/v1/accounts/${args.operatorId}`);
      if (!res.ok) throw new Error(`mirror account ${args.operatorId} -> HTTP ${res.status}`);
      const body: any = await res.json();
      return (body.balance?.balance ?? 0) / 1e8;
    },
  };
  return { client, close: () => sdkClient.close() };
}

/**
 * Build full Hedera deps from env config + the agent key. Returns null
 * when the leg is disabled (SETPAY_HEDERA unset) so callers wire
 * nothing and settlement runs exactly as before.
 */
export function createHederaDeps(args: {
  config: HederaEnvConfig;
  privateKey: string;
  log?: (event: Record<string, unknown>) => void;
}): { deps: HederaDeps; close: () => void } | null {
  if (!args.config.enabled) return null;
  const evm = createEthersTriggerClient({
    rpcUrl: args.config.rpcUrl,
    privateKey: args.privateKey,
    contractAddress: args.config.contractAddress,
  });
  const { client: sdk, close } = createSdkClient({
    operatorId: args.config.operatorId,
    privateKeyHex: args.privateKey,
    mirrorBase: args.config.mirrorBase,
  });
  return {
    deps: {
      evm,
      sdk,
      topicId: args.config.topicId,
      operatorId: args.config.operatorId,
      payeeAccountId: args.config.payeeAccountId,
      receiptTokenId: args.config.receiptTokenId,
      log: args.log,
    },
    close,
  };
}
