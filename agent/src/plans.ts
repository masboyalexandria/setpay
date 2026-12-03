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

import type { ParsedIntent } from "./parser.js";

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
