// SetPay Agent — instalment settlement with spending guardrails.
//
// Guardrails (BUILD-SPEC §2.5 + §9.1, adopted from the BuidlGuidl x402
// workshop pattern: an agent wallet whose limits block bad payments):
// 1. Per-instalment cap: an instalment never exceeds plan.amount.
// 2. Per-plan cap: cumulative paid never exceeds plan.amount * plan.payments.
// 3. Daily cap: total settled by the agent wallet in 24h never exceeds the
//    configured ceiling; an instalment that would breach it is rejected
//    whole, never executed partially.
// 4. Payee allowlist: USDC proceeds go only to the active plan's payee.
//    Router allowlist lives in uniswap.ts (swap tx target check).
// 5. Kill switch: settlement can be halted without stopping the watcher.
// Every rejection emits a structured log event (reason, planId, amount,
// destination) so a blocked payment is as filmable/auditable as a settled one.
// The parser only produces intent; guardrails here are the last word before
// any signature.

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
  | "INSTALMENT_CAP"
  | "PLAN_CAP"
  | "DAILY_CAP"
  | "PAYEE_NOT_ALLOWLISTED"
  | "INSUFFICIENT_SWAP_OUTPUT";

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

/**
 * Settle one due instalment: guardrails -> swap -> pay the plan amount.
 * Swap output above the instalment stays in the agent escrow for later
 * instalments; output below the instalment rejects (never a partial pay).
 */
export async function settleInstalment(args: SettleArgs): Promise<SettleResult> {
  const { plan, guardrails, ledger } = args;
  const log = args.log ?? (() => {});
  const amount = args.requestedAmountUsdc ?? plan.amountUsdc;
  const payTo = args.payTo ?? plan.payee;

  const reject = (code: GuardrailCode, message: string): never => {
    log({
      event: "guardrail-rejection",
      code,
      planId: plan.planId,
      amountUsdc: amount.toString(),
      payee: payTo,
      reason: message,
    });
    throw new GuardrailRejection(code, message);
  };

  if (guardrails.killSwitch) reject("KILL_SWITCH", "settlement kill switch is on — instalment not executed");
  if (plan.paymentsDone >= plan.payments) {
    reject("PLAN_COMPLETE", `plan ${plan.planId} already settled ${plan.paymentsDone}/${plan.payments} instalments`);
  }
  if (amount > plan.amountUsdc) {
    reject("INSTALMENT_CAP", `instalment ${amount} exceeds per-instalment cap ${plan.amountUsdc} (plan.amount)`);
  }
  const planCap = plan.amountUsdc * BigInt(plan.payments);
  if (ledger.paidUnderPlanUsdc + amount > planCap) {
    reject("PLAN_CAP", `cumulative ${ledger.paidUnderPlanUsdc + amount} would exceed plan cap ${planCap}`);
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

  log({ event: "guardrails-passed", planId: plan.planId, amountUsdc: amount.toString(), payee: payTo });

  const swap = await args.executeSwap(plan.amountInPerInstalment);
  log({ event: "swap-settled", planId: plan.planId, swapTxHash: swap.swapTxHash, amountOutUsdc: swap.amountOutUsdc.toString(), routing: swap.routing });

  if (swap.amountOutUsdc < amount) {
    reject(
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
