// SetPay Agent — watch loop: poll the plan registry, settle due
// instalments through the full executor.
//
// The watcher is the autonomous half of the agent. Every poll:
//   1. reads registry.dueInstalments(now) — the local plan book is the
//      settlement source of truth (wall-clock schedule, paymentsDone,
//      approved ceiling). The Lasna vault tick is observed for logging
//      only; it never triggers a payment by itself.
//   2. settles ONLY plans whose payer is the agent wallet. Foreign-payer
//      plans — including legacy on-chain plan #1 (old payer wallet,
//      native denomination) — are skipped and logged, never touched.
//   3. calls executeDueInstalment with requireDue semantics: ENS
//      re-resolution at settlement, guardrails, quote assertions, pay
//      simulation, reconcile-before-retry. Dedup is keyed (planId:index):
//      an in-flight set blocks overlapping polls from double-executing,
//      the settlement store replays completed instalments without moving
//      money, and the registry advances paymentsDone so a settled
//      instalment never comes due twice.
//   4. logs every outcome as structured events — settlement transitions
//      (REQUESTED -> GUARDRAIL_PASSED/REFUSED -> EXECUTING ->
//      COMPLETED/FAILED + result hash) come from the executor; the
//      watcher adds watch-poll / watch-skip / watch-settled /
//      watch-refused / watch-failed around them.
//
// Kill switch: when active (SETPAY_KILL_SWITCH=1 or the kill file, see
// cli.ts), settlement stops but the watcher keeps polling and logging —
// due plans are reported as skipped, and settlement resumes on the next
// poll after the switch clears. The executor's own KILL_SWITCH guardrail
// is the backstop behind the watcher's skip.
//
// Plans settle sequentially within a poll: one agent wallet means one
// nonce stream, so concurrent swaps would collide. A refusal or failure
// on one plan never blocks the next plan in the same poll.

import {
  executeDueInstalment,
  executorPlanFromLocal,
  instalmentKey,
  GuardrailRejection,
  SettlementReconcileError,
  type ExecuteDueArgs,
  type ExecuteDueResult,
  type GuardrailConfig,
  type SettlementStore,
} from "./settle.js";
import type { LocalPlan, PlanRegistry } from "./plans.js";
import type { HederaAuditHook, HederaRecord } from "./hedera.js";

export interface WatchDeps {
  registry: PlanRegistry;
  /** The only payer this watcher settles for (the agent operational wallet). */
  agentAddress: string;
  /** Guardrails, or a factory re-read every poll (kill switch / caps). */
  guardrails: GuardrailConfig | (() => GuardrailConfig);
  /** Kill-switch probe re-read every poll; defaults to guardrails.killSwitch. */
  killSwitch?: () => boolean;
  now?: () => number;
  /** Settlement store shared across polls (persistent in production). */
  store?: SettlementStore;
  resolveEns?: ExecuteDueArgs["resolveEns"];
  uniswap: ExecuteDueArgs["uniswap"];
  simulatePay: ExecuteDueArgs["simulatePay"];
  transferUsdc: ExecuteDueArgs["transferUsdc"];
  getReceipt?: ExecuteDueArgs["getReceipt"];
  getPayeeUsdcBalance?: ExecuteDueArgs["getPayeeUsdcBalance"];
  /**
   * Funding hook run before each settlement (e.g. wrap ETH -> WETH).
   * May return the funding WRAP tx hash, carried into the settlement
   * record + Hedera audit message.
   */
  ensureFunding?: (plan: LocalPlan) => Promise<void | { wrapTxHash?: string }>;
  /**
   * Hedera decision-audit hook (HCS publish per decision, failure-
   * isolated). Absent = Hedera leg disabled; settlement is unaffected.
   */
  hederaAudit?: HederaAuditHook;
  /** Executor override for tests; default executeDueInstalment. */
  execute?: typeof executeDueInstalment;
  /** Optional read-only observation each poll (e.g. Lasna scheduler tick). */
  observe?: () => Promise<void>;
  log?: (event: Record<string, unknown>) => void;
}

/** Cross-poll dedup state: in-flight instalments + attempt counters. */
export interface WatchState {
  inFlight: Set<string>;
  attempts: Map<string, number>;
}

export function createWatchState(): WatchState {
  return { inFlight: new Set(), attempts: new Map() };
}

export interface WatchSettled {
  instalmentKey: string;
  planId: string;
  instalmentIndex: number;
  swapTxHash: string;
  payTxHash: string;
  resultHash?: string;
  routing: string;
  priceImpact?: number;
  resolvedPayee: string;
  resolvedVia?: string;
  idempotentReplay: boolean;
  /** Hedera audit evidence for this decision (HCS seq/tx, receipt status, errors). */
  hedera?: HederaRecord;
}

export interface WatchRefused {
  instalmentKey: string;
  planId: string;
  instalmentIndex: number;
  code: string;
  reason: string;
}

export interface WatchFailed {
  instalmentKey: string;
  planId: string;
  instalmentIndex: number;
  code: string;
  reason: string;
}

export interface WatchSkipped {
  planId: string;
  instalmentIndex?: number;
  reason: "foreign-payer" | "kill-switch" | "in-flight" | "plan-vanished";
  detail: string;
}

export interface WatchPollResult {
  polledAt: number;
  killSwitch: boolean;
  dueCount: number;
  settled: WatchSettled[];
  refused: WatchRefused[];
  failed: WatchFailed[];
  skipped: WatchSkipped[];
}

const DAY_MS = 24 * 3600 * 1000;

/** One watcher poll: settle every due agent-payer instalment once. */
export async function pollOnce(deps: WatchDeps, state: WatchState = createWatchState()): Promise<WatchPollResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const execute = deps.execute ?? executeDueInstalment;
  const polledAt = now();
  const baseGuardrails = typeof deps.guardrails === "function" ? deps.guardrails() : deps.guardrails;
  const killSwitch = deps.killSwitch ? deps.killSwitch() : baseGuardrails.killSwitch;
  const guardrails: GuardrailConfig = { ...baseGuardrails, killSwitch };

  const result: WatchPollResult = {
    polledAt,
    killSwitch,
    dueCount: 0,
    settled: [],
    refused: [],
    failed: [],
    skipped: [],
  };

  if (deps.observe) {
    try {
      await deps.observe();
    } catch (err) {
      log({ event: "watch-observe-failed", reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const due = deps.registry.dueInstalments(polledAt);
  result.dueCount = due.length;
  log({
    event: "watch-poll",
    polledAt,
    dueCount: due.length,
    killSwitch,
    agent: deps.agentAddress,
  });

  for (const { plan, instalment } of due) {
    const instalmentIndex = plan.paymentsDone;
    const key = instalmentKey(plan.planId, instalmentIndex);
    if (instalment.index !== instalmentIndex) {
      log({
        event: "watch-schedule-mismatch",
        instalmentKey: key,
        instalmentIndex,
        registryInstalmentIndex: instalment.index,
        reason: "registry due instalment does not match paymentsDone — settling paymentsDone index only",
      });
    }

    // Foreign-payer plans are never settled by this agent. Legacy
    // on-chain plan #1 (old payer, native denomination) lands here.
    if (plan.payer.toLowerCase() !== deps.agentAddress.toLowerCase()) {
      result.skipped.push({
        planId: plan.planId,
        instalmentIndex,
        reason: "foreign-payer",
        detail: `payer ${plan.payer} is not the agent wallet ${deps.agentAddress}`,
      });
      log({ event: "watch-skip", instalmentKey: key, planId: plan.planId, reason: "foreign-payer", payer: plan.payer });
      continue;
    }

    // Kill switch stops settlement, never the watcher.
    if (killSwitch) {
      result.skipped.push({
        planId: plan.planId,
        instalmentIndex,
        reason: "kill-switch",
        detail: "settlement kill switch is on — watcher keeps polling",
      });
      log({ event: "watch-skip", instalmentKey: key, planId: plan.planId, reason: "kill-switch" });
      continue;
    }

    // Dedup: an overlapping poll must not execute the same instalment.
    if (state.inFlight.has(key)) {
      result.skipped.push({
        planId: plan.planId,
        instalmentIndex,
        reason: "in-flight",
        detail: `instalment ${key} is already executing in another poll`,
      });
      log({ event: "watch-skip", instalmentKey: key, planId: plan.planId, reason: "in-flight" });
      continue;
    }

    const fresh = deps.registry.getPlan(plan.planId);
    if (!fresh) {
      result.skipped.push({
        planId: plan.planId,
        instalmentIndex,
        reason: "plan-vanished",
        detail: `plan ${plan.planId} disappeared from the registry between poll and settlement`,
      });
      log({ event: "watch-skip", instalmentKey: key, planId: plan.planId, reason: "plan-vanished" });
      continue;
    }

    const attempt = (state.attempts.get(key) ?? 0) + 1;
    state.attempts.set(key, attempt);
    state.inFlight.add(key);
    log({
      event: "watch-settle-start",
      instalmentKey: key,
      planId: fresh.planId,
      instalmentIndex: fresh.paymentsDone,
      attempt,
      payee: fresh.payee,
      payeeName: fresh.payeeName,
      amountUsdc: fresh.amountUsdc.toString(),
      instalmentStatus: instalment.status,
    });

    try {
      let wrapTxHash: string | undefined;
      if (deps.ensureFunding) {
        const funding = await deps.ensureFunding(fresh);
        wrapTxHash = funding?.wrapTxHash;
      }
      const settled: ExecuteDueResult = await execute({
        plan: executorPlanFromLocal(fresh),
        guardrails,
        ledger: {
          spentTodayUsdc: deps.registry.spentSince(now() - DAY_MS),
          paidUnderPlanUsdc: fresh.spentUsdc,
        },
        instalmentIndex: fresh.paymentsDone,
        requireDue: true,
        now,
        resolveEns: deps.resolveEns,
        uniswap: deps.uniswap,
        simulatePay: deps.simulatePay,
        transferUsdc: deps.transferUsdc,
        getReceipt: deps.getReceipt,
        getPayeeUsdcBalance: deps.getPayeeUsdcBalance,
        store: deps.store,
        registry: deps.registry,
        wrapTxHash,
        hederaScheduleId: fresh.hedera?.scheduleId,
        hederaAudit: deps.hederaAudit,
        refreshState: async () => {
          const reloaded = deps.registry.getPlan(fresh.planId);
          if (!reloaded) return null;
          return {
            plan: executorPlanFromLocal(reloaded),
            ledger: {
              spentTodayUsdc: deps.registry.spentSince(now() - DAY_MS),
              paidUnderPlanUsdc: reloaded.spentUsdc,
            },
          };
        },
        log,
      });
      result.settled.push({
        instalmentKey: key,
        planId: fresh.planId,
        instalmentIndex: settled.instalmentIndex,
        swapTxHash: settled.swapTxHash,
        payTxHash: settled.payTxHash,
        resultHash: settled.record.resultHash,
        routing: settled.routing,
        priceImpact: settled.priceImpact,
        resolvedPayee: settled.resolvedPayee,
        resolvedVia: settled.resolvedVia,
        idempotentReplay: settled.idempotentReplay ?? false,
        hedera: settled.record.hedera,
      });
      log({
        event: "watch-settled",
        instalmentKey: key,
        planId: fresh.planId,
        instalmentIndex: settled.instalmentIndex,
        swapTxHash: settled.swapTxHash,
        payTxHash: settled.payTxHash,
        resultHash: settled.record.resultHash,
        routing: settled.routing,
        priceImpact: settled.priceImpact,
        resolvedPayee: settled.resolvedPayee,
        resolvedVia: settled.resolvedVia,
        idempotentReplay: settled.idempotentReplay ?? false,
        ...(settled.record.hedera
          ? {
              hederaHcsSequence: settled.record.hedera.hcsSequence,
              hederaHcsTx: settled.record.hedera.hcsTx,
              hederaReceiptStatus: settled.record.hedera.receiptStatus,
              hederaErrors: settled.record.hedera.errors,
            }
          : {}),
      });
    } catch (err) {
      if (err instanceof GuardrailRejection) {
        result.refused.push({
          instalmentKey: key,
          planId: fresh.planId,
          instalmentIndex: fresh.paymentsDone,
          code: err.code,
          reason: err.message,
        });
        log({
          event: "watch-refused",
          instalmentKey: key,
          planId: fresh.planId,
          instalmentIndex: fresh.paymentsDone,
          code: err.code,
          reason: err.message,
        });
      } else if (err instanceof SettlementReconcileError) {
        result.failed.push({
          instalmentKey: key,
          planId: fresh.planId,
          instalmentIndex: fresh.paymentsDone,
          code: err.code,
          reason: err.message,
        });
        log({
          event: "watch-pending-reconcile",
          instalmentKey: key,
          planId: fresh.planId,
          instalmentIndex: fresh.paymentsDone,
          code: err.code,
          reason: err.message,
        });
      } else {
        const reason = err instanceof Error ? err.message : String(err);
        result.failed.push({
          instalmentKey: key,
          planId: fresh.planId,
          instalmentIndex: fresh.paymentsDone,
          code: "EXECUTION_FAILED",
          reason,
        });
        log({
          event: "watch-failed",
          instalmentKey: key,
          planId: fresh.planId,
          instalmentIndex: fresh.paymentsDone,
          reason,
        });
      }
    } finally {
      state.inFlight.delete(key);
    }
  }

  log({
    event: "watch-poll-complete",
    polledAt,
    dueCount: result.dueCount,
    settled: result.settled.length,
    refused: result.refused.length,
    failed: result.failed.length,
    skipped: result.skipped.length,
    killSwitch,
  });
  return result;
}

export interface RunWatchOptions {
  /** Poll count; Number.POSITIVE_INFINITY runs until killed. */
  iterations: number;
  intervalMs: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Run the watch loop for `iterations` polls, sharing dedup state. */
export async function runWatch(deps: WatchDeps, opts: RunWatchOptions): Promise<WatchPollResult[]> {
  const log = deps.log ?? (() => {});
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const state = createWatchState();
  const results: WatchPollResult[] = [];
  log({
    event: "watch-start",
    agent: deps.agentAddress,
    iterations: Number.isFinite(opts.iterations) ? opts.iterations : "infinite",
    intervalMs: opts.intervalMs,
  });
  for (let i = 0; i < opts.iterations; i++) {
    results.push(await pollOnce(deps, state));
    if (i + 1 < opts.iterations) await sleep(opts.intervalMs);
  }
  log({ event: "watch-stop", polls: results.length });
  return results;
}
