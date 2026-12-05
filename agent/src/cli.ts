// SetPay Agent — CLI.
//
// Commands:
//   parse "<sentence>"            parse intent (EN/ID), print structured plan
//   ens-resolve <name>            resolve an ENS name via ENSv2 (+ legacy fallback)
//   ens-register <label> <payee>  register label.eth in ENSv2 Sepolia, set addr record
//   plans                         list SetPay vault plans (Lasna) + due ids
//   quote                         live Uniswap quote WETH->USDC (Sepolia)
//   demo ["<sentence>"]           end-to-end live demo: parse -> ENS resolve ->
//                                 guardrail rejection -> wrap -> swap -> pay USDC
//   run-once ["<sentence>"]       settle one instalment now (real txs)
//   plan-create "<sentence>" [--due-now]
//                                 parse -> ENS resolve -> Lasna match/create ->
//                                 record the local plan (ceiling approved,
//                                 pay per use); --due-now makes instalment 0
//                                 due immediately for the watcher
//   watch [--iterations N] [--interval-ms MS]
//                                 poll registry.dueInstalments() and settle
//                                 due agent-payer instalments through the
//                                 executor (requireDue, dedup planId:index,
//                                 transition logging). Foreign-payer plans
//                                 (legacy #1) are skipped, never touched.
//   hedera-status                 Hedera leg state: operator + contract HBAR,
//                                 HSS dueCount, HCS topic sequences, SPRC status
//   hedera-audit <planId> <index> [--wrap <hash>] [--schedule <id>] [--code <CODE>]
//                                 publish the HCS decision audit for an existing
//                                 settlement record, read it back from the
//                                 mirror node, and record the evidence
//   hedera-schedule <planId> [--in-seconds N] [--wait]
//                                 schedule the HSS instalment trigger for a
//                                 plan's next instalment (default: its due
//                                 time; --in-seconds overrides for demos);
//                                 --wait polls until HSS executes it and
//                                 prints the mirror-node execution proof
//
// Hedera leg (SETPAY_HEDERA=1): plan-create schedules the HSS trigger for
// instalment 0; every settlement decision (completed or guardrail-refused)
// publishes an HCS audit message; SPRC receipt transfers run per
// completed settlement (token 0.0.11732424, env-overridable).
// Hedera failures are logged + recorded and never block settlement.
//
// Secrets are read from files/env at runtime and never printed:
//   AGENT_KEY_FILE        (default ~/workspace/frantic-and-agents/ethglobal-agent-sepolia-key.txt)
//   UNISWAP_API_KEY_FILE  (default ~/workspace/ethglobal-agentic-markets/uniswap-api-key.txt)
//   UNISWAP_API_KEY       (env override)
// Guardrails: AGENT_DAILY_CAP_USDC (default 100), SETPAY_KILL_SWITCH=1
// (or create agent/.setpay-kill-switch) — stops settlement, not the watcher.
// State: SETPAY_STATE_FILE (default agent/.setpay-state.json),
// SETPAY_SETTLEMENTS_FILE (default agent/.setpay-settlements.json).

import { createPublicClient, createWalletClient, http, parseUnits, formatUnits, formatEther, defineChain, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

import { parseIntent, ParseRejection } from "./parser.js";
import { createUniswapClient, executeSwapViaApi, SEPOLIA_TOKENS, SEPOLIA_UNIVERSAL_ROUTER_2_1_2 } from "./uniswap.js";
import {
  settleInstalment,
  executeDueInstalment,
  executorPlanFromLocal,
  FileSettlementStore,
  GuardrailRejection,
  hederaAuditInputFromRecord,
  publishHederaAudit,
  instalmentKey,
  type PlanTerms,
} from "./settle.js";
import {
  createHederaDeps,
  createHederaAuditHook,
  hederaConfigFromEnv,
  scheduleInstalmentTrigger,
  readHederaStatus,
  readAuditMessage,
  readScheduleExecution,
  hashscanTx,
  hashscanSchedule,
  hashscanTopic,
  hashscanContract,
  type HederaDeps,
} from "./hedera.js";
import { resolvePayeeName, registerEnsV2Name, repairEnsV2Resolver, EnsRejection, readPaymentPreference, describePaymentPreference } from "./ens.js";
import {
  readPlans,
  readDuePlanIds,
  findMatchingPlan,
  createPlanForIntent,
  PlanRegistry,
  FilePlanStore,
  approveCeiling,
  LASNA_RPC,
  LASNA_CHAIN_ID,
} from "./plans.js";
import { runWatch } from "./watch.js";

const SEPOLIA_RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const EXPLORER = "https://sepolia.etherscan.io/tx/";

function readSecretFile(envName: string, fallback: string): string {
  const path = process.env[envName] ?? fallback;
  try {
    return readFileSync(path.replace(/^~/, homedir()), "utf8").trim();
  } catch {
    throw new Error(
      `Missing secret file for ${envName}: ${path}. ` +
        `Point ${envName} at a file containing the value, ` +
        `or run the keyless test suite instead: npm test`,
    );
  }
}

function agentAccount() {
  const pk = readSecretFile("AGENT_KEY_FILE", "~/workspace/frantic-and-agents/ethglobal-agent-sepolia-key.txt");
  return privateKeyToAccount(pk as `0x${string}`);
}

function sepoliaClients() {
  const account = agentAccount();
  const publicClient = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC) });
  const walletClient = createWalletClient({ account, chain: sepolia, transport: http(SEPOLIA_RPC) });
  return { account, publicClient, walletClient };
}

const lasnaChain = defineChain({
  id: LASNA_CHAIN_ID,
  name: "Reactive Lasna",
  nativeCurrency: { name: "REACT", symbol: "REACT", decimals: 18 },
  rpcUrls: { default: { http: [LASNA_RPC] } },
});

function lasnaClients() {
  const account = agentAccount();
  const publicClient = createPublicClient({ chain: lasnaChain, transport: http(LASNA_RPC) });
  const walletClient = createWalletClient({ account, chain: lasnaChain, transport: http(LASNA_RPC) });
  return { account, publicClient, walletClient };
}

function uniswapClient() {
  const apiKey = process.env.UNISWAP_API_KEY ?? readSecretFile("UNISWAP_API_KEY_FILE", "~/workspace/ethglobal-agentic-markets/uniswap-api-key.txt");
  return createUniswapClient({ apiKey });
}

const ERC20_ABI = [
  { name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { name: "transfer", type: "function", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { name: "deposit", type: "function", stateMutability: "payable", inputs: [], outputs: [] },
] as const;

function jsonLog(event: Record<string, unknown>) {
  console.log(JSON.stringify(event));
}

/** Durable agent state paths (gitignored): plan book + settlement records. */
function statePaths() {
  return {
    plans: process.env.SETPAY_STATE_FILE ?? fileURLToPath(new URL("../.setpay-state.json", import.meta.url)),
    settlements:
      process.env.SETPAY_SETTLEMENTS_FILE ?? fileURLToPath(new URL("../.setpay-settlements.json", import.meta.url)),
    killFile: process.env.SETPAY_KILL_FILE ?? fileURLToPath(new URL("../.setpay-kill-switch", import.meta.url)),
  };
}

function openRegistry() {
  const paths = statePaths();
  return { registry: new PlanRegistry(new FilePlanStore(paths.plans)), paths };
}

/**
 * Kill switch: SETPAY_KILL_SWITCH=1 at startup, or the kill file at any
 * time. Re-read every watcher poll, so creating the file stops settlement
 * within one interval without killing the watcher process.
 */
function killSwitchActive(): boolean {
  return process.env.SETPAY_KILL_SWITCH === "1" || existsSync(statePaths().killFile);
}

function guardrailsFromEnv() {
  return {
    dailyCapUsdc: parseUnits(process.env.AGENT_DAILY_CAP_USDC ?? "100", 6),
    killSwitch: killSwitchActive(),
  };
}

/**
 * Hedera leg context (SETPAY_HEDERA=1). The agent operational key file
 * controls both the Sepolia wallet and the Hedera EVM account; the key
 * is read here and handed to the client factories — never printed.
 * Returns null when the leg is disabled: callers then wire nothing and
 * settlement runs exactly as before. `force` is for the explicit
 * hedera-* commands, whose invocation is itself the opt-in.
 */
function hederaContext(force = false): { deps: HederaDeps; close: () => void } | null {
  const config = hederaConfigFromEnv();
  if (force) config.enabled = true;
  if (!config.enabled) return null;
  const privateKey = readSecretFile("AGENT_KEY_FILE", "~/workspace/frantic-and-agents/ethglobal-agent-sepolia-key.txt");
  return createHederaDeps({ config, privateKey, log: jsonLog });
}

/**
 * Schedule the HSS instalment trigger for a plan's next instalment and
 * record the evidence on the plan. Failure-isolated: scheduling
 * problems are logged + recorded on the plan, never thrown — plan
 * creation and settlement proceed on the registry schedule regardless.
 */
async function maybeScheduleHederaTrigger(
  registry: PlanRegistry,
  planId: string,
  dueAtMs: number,
  hedera: { deps: HederaDeps } | null,
): Promise<void> {
  if (!hedera) return;
  try {
    const result = await scheduleInstalmentTrigger({ evm: hedera.deps.evm, dueAtMs, log: jsonLog });
    registry.recordHederaSchedule(planId, result.record);
    if (result.ok) {
      console.log(
        `hedera: HSS trigger scheduled for plan ${planId} — schedule ${result.record.scheduleId} at ${new Date((result.expirySecond ?? 0) * 1000).toISOString()} ${hashscanSchedule(result.record.scheduleId ?? "")}`,
      );
    } else {
      console.log(`hedera: HSS trigger not scheduled for plan ${planId}: ${result.record.errors.join("; ")}`);
    }
  } catch (err) {
    // scheduleInstalmentTrigger is failure-isolated by contract; this is belt-and-braces.
    const reason = `HSS schedule wiring failed: ${err instanceof Error ? err.message : String(err)}`;
    jsonLog({ event: "hedera-schedule-wiring-failed", planId, reason });
    try {
      registry.recordHederaSchedule(planId, { errors: [reason] });
    } catch {
      // plan vanished — nothing to record on
    }
  }
}

/** Chain wiring shared by demo/run-once and the watcher. */
function settlementWiring(ctx: ReturnType<typeof sepoliaClients>) {
  const { account, publicClient, walletClient } = ctx;
  const simulatePay = async (to: string, amountUsdc: bigint) => {
    await publicClient.call({
      account: account.address as `0x${string}`,
      to: SEPOLIA_TOKENS.USDC as `0x${string}`,
      data: encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [to as `0x${string}`, amountUsdc] }),
    });
  };
  const transferUsdc = async (to: string, amountUsdc: bigint) => {
    const hash = await walletClient.writeContract({
      address: SEPOLIA_TOKENS.USDC as `0x${string}`,
      abi: ERC20_ABI,
      functionName: "transfer",
      args: [to as `0x${string}`, amountUsdc],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`USDC transfer ${hash} reverted`);
    return hash;
  };
  const getPayeeUsdcBalance = async (address: string): Promise<bigint> =>
    publicClient.readContract({
      address: SEPOLIA_TOKENS.USDC as `0x${string}`,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [address as `0x${string}`],
    });
  const getReceipt = async (hash: string) => {
    try {
      const receipt = await publicClient.getTransactionReceipt({ hash: hash as `0x${string}` });
      return { status: receipt.status };
    } catch {
      return null;
    }
  };
  return { simulatePay, transferUsdc, getPayeeUsdcBalance, getReceipt };
}

async function resolveIntentPayee(intent: ReturnType<typeof parseIntent>, publicClient: any) {
  if (intent.payee) return { address: intent.payee, via: "address" as const };
  if (intent.payeeName) {
    const resolved = await resolvePayeeName(intent.payeeName, publicClient);
    return { address: resolved.address, via: resolved.via };
  }
  throw new Error("intent has no payee");
}

async function cmdParse(sentence: string) {
  const intent = parseIntent(sentence);
  console.log(intent.summary);
  console.log(
    JSON.stringify(
      { ...intent, amountWei: intent.amountWei.toString() },
      null,
      2,
    ),
  );
}

async function cmdEnsResolve(name: string) {
  const { publicClient } = sepoliaClients();
  const resolved = await resolvePayeeName(name, publicClient);
  console.log(`${resolved.name} -> ${resolved.address} (via ${resolved.via})`);
}

async function cmdEnsRegister(label: string, payee: string) {
  const { account, publicClient, walletClient } = sepoliaClients();
  const secret = `0x${randomBytes(32).toString("hex")}` as `0x${string}`;
  const result = await registerEnsV2Name({
    label,
    owner: account.address,
    payeeAddress: payee,
    publicClient,
    walletClient,
    secret,
    log: jsonLog,
  });
  console.log(JSON.stringify(result, null, 2));
  const resolved = await resolvePayeeName(result.name, publicClient);
  console.log(`resolve check: ${resolved.name} -> ${resolved.address} (via ${resolved.via})`);
}

async function cmdPlans() {
  const { publicClient } = lasnaClients();
  const plans = await readPlans(publicClient);
  for (const p of plans) {
    console.log(
      `plan ${p.planId} payer=${p.payer} payee=${p.payee} amount=${p.amount} intervalTicks=${p.intervalTicks} paymentsLeft=${p.paymentsLeft} nextDueTick=${p.nextDueTick} active=${p.active}`,
    );
  }
  const { tick, due } = await readDuePlanIds(publicClient);
  console.log(`scheduler tick=${tick} due=[${due.join(", ")}]`);
}

async function cmdQuote() {
  const { account } = sepoliaClients();
  const client = uniswapClient();
  const q = await client.quote({
    tokenIn: SEPOLIA_TOKENS.WETH,
    tokenOut: SEPOLIA_TOKENS.USDC,
    amount: "10000000000000",
    swapper: account.address,
    chainId: 11155111,
  });
  console.log(`routing=${q.routing} amountOut=${q.quote?.output?.amount} priceImpact=${q.quote?.priceImpact} permitData=${q.permitData ? "present" : "null"}`);
  console.log("note: Sepolia pool prices are testnet-only and not realistic market prices.");
}

/** Wrap ETH -> WETH, preferring the Uniswap API WRAP route; WETH.deposit() is the fallback. */
async function ensureWeth(wrapAmount: bigint, ctx: ReturnType<typeof sepoliaClients>): Promise<{ wrapTxHash?: string; route: string }> {
  const { account, publicClient, walletClient } = ctx;
  const bal: bigint = await publicClient.readContract({
    address: SEPOLIA_TOKENS.WETH as `0x${string}`,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [account.address as `0x${string}`],
  });
  if (bal >= wrapAmount) return { route: "already-funded" };
  const need = wrapAmount - bal;
  try {
    const res = await executeSwapViaApi({
      client: uniswapClient(),
      account,
      publicClient,
      walletClient,
      tokenIn: SEPOLIA_TOKENS.NATIVE_ETH,
      tokenOut: SEPOLIA_TOKENS.WETH,
      amountIn: need,
      log: jsonLog,
    });
    return { wrapTxHash: res.swapTxHash, route: `uniswap-api:${res.routing}` };
  } catch (err) {
    jsonLog({ step: "wrap-api-failed-fallback-deposit", reason: err instanceof Error ? err.message : String(err) });
    const hash = await walletClient.writeContract({
      address: SEPOLIA_TOKENS.WETH as `0x${string}`,
      abi: ERC20_ABI,
      functionName: "deposit",
      value: need,
    });
    await publicClient.waitForTransactionReceipt({ hash });
    return { wrapTxHash: hash, route: "weth-deposit" };
  }
}

async function runDemo(sentence: string, settleNow: boolean) {
  const ctx = sepoliaClients();
  const { account, publicClient, walletClient } = ctx;
  const evidence: Record<string, unknown> = { agent: account.address, sentence };

  const intent = parseIntent(sentence);
  console.log(`intent: ${intent.summary}`);
  evidence.intent = { ...intent, amountWei: intent.amountWei.toString() };

  const resolved = await resolveIntentPayee(intent, publicClient);
  console.log(`payee: ${intent.payeeName ?? intent.payee} -> ${resolved.address} (via ${resolved.via})`);
  evidence.resolvedPayee = resolved;

  // Plan discovery on Lasna (match or create). A funding blocker is reported
  // explicitly and settlement continues on local terms derived from the intent.
  const discovered = await discoverPlanId(intent, resolved.address, account.address);
  const planId = discovered.planId;
  evidence.plan = discovered.evidence;

  const guardrails = guardrailsFromEnv();
  const dailyCapUsdc = guardrails.dailyCapUsdc;
  // 0.000002 WETH per instalment (quotes ~748 USDC testnet, impact 0.61%):
  // tiny by design — Sepolia pool prices are testnet artifacts, and the
  // agent's Sepolia ETH must stretch across demo/video runs.
  const amountInPerInstalment = BigInt(process.env.AGENT_AMOUNT_IN_WEI ?? "2000000000000");
  const amountUsdc = intent.tokenSymbol === "USDC" ? intent.amountWei : parseUnits("5", 6);

  // Durable plan book: paymentsDone/ledger persist across runs, so repeat
  // demo runs settle the NEXT instalment instead of re-paying instalment 0.
  const { registry, paths } = openRegistry();
  let localPlan = registry.getPlan(planId);
  if (!localPlan) {
    localPlan = registry.createPlan({
      intent,
      resolvedPayee: resolved.address,
      payer: account.address,
      ceiling: approveCeiling({
        amountUsdc,
        payments: intent.payments,
        tokenOut: SEPOLIA_TOKENS.USDC,
        spender: SEPOLIA_UNIVERSAL_ROUTER_2_1_2,
        approvedAt: Date.now(),
      }),
      tokenIn: SEPOLIA_TOKENS.WETH,
      amountInPerInstalment,
      amountUsdc,
      planId,
      onChainPlanId: planId === "local" ? undefined : planId,
    });
    console.log(`registry: plan ${planId} recorded (ceiling ${formatUnits(localPlan.ceiling.ceilingUsdc, 6)} USDC approved, pay per use)`);
    // Hedera leg: schedule the HSS trigger for instalment 0's due time.
    const hederaForPlan = hederaContext();
    try {
      await maybeScheduleHederaTrigger(registry, planId, localPlan.instalments[0]?.dueAt ?? Date.now(), hederaForPlan);
    } finally {
      hederaForPlan?.close();
    }
    localPlan = registry.getPlan(planId) ?? localPlan;
  }
  evidence.registry = {
    planId: localPlan.planId,
    status: localPlan.status,
    paymentsDone: localPlan.paymentsDone,
    payments: localPlan.payments,
    spentUsdc: formatUnits(localPlan.spentUsdc, 6),
    ceilingUsdc: formatUnits(localPlan.ceiling.ceilingUsdc, 6),
    nextDueAt: localPlan.nextDueAt,
  };
  if (localPlan.status === "completed") {
    console.log(`registry: plan ${planId} already completed (${localPlan.paymentsDone}/${localPlan.payments}) — nothing to settle`);
    console.log(JSON.stringify(evidence, null, 2));
    return;
  }

  const plan: PlanTerms = {
    planId,
    payee: resolved.address,
    amountUsdc,
    payments: intent.payments,
    paymentsDone: localPlan.paymentsDone,
    tokenIn: SEPOLIA_TOKENS.WETH,
    amountInPerInstalment,
  };
  const ledger = {
    spentTodayUsdc: registry.spentSince(Date.now() - 24 * 3600 * 1000),
    paidUnderPlanUsdc: localPlan.spentUsdc,
  };

  const executeSwap = async (amountIn: bigint) => {
    const res = await executeSwapViaApi({
      client: uniswapClient(),
      account,
      publicClient,
      walletClient,
      tokenIn: SEPOLIA_TOKENS.WETH,
      tokenOut: SEPOLIA_TOKENS.USDC,
      amountIn,
      log: jsonLog,
    });
    return { swapTxHash: res.swapTxHash, amountOutUsdc: BigInt(res.amountOut), routing: res.routing };
  };
  const { simulatePay, transferUsdc, getPayeeUsdcBalance, getReceipt } = settlementWiring(ctx);

  // Guardrail proof: an instalment above the daily cap is rejected whole.
  try {
    await settleInstalment({
      plan,
      guardrails,
      // Simulate a wallet that already settled up to today's ceiling.
      ledger: { spentTodayUsdc: dailyCapUsdc, paidUnderPlanUsdc: 0n },
      requestedAmountUsdc: plan.amountUsdc,
      executeSwap,
      transferUsdc,
      log: jsonLog,
    });
    console.log("guardrail demo: UNEXPECTED — over-cap instalment was not rejected");
  } catch (err) {
    if (err instanceof GuardrailRejection) {
      console.log(`guardrail demo: instalment beyond the daily cap rejected (${err.code})`);
      evidence.guardrailRejection = err.code;
    } else throw err;
  }

  if (!settleNow) {
    console.log(JSON.stringify(evidence, null, 2));
    return;
  }

  const wrap = await ensureWeth(plan.amountInPerInstalment, ctx);
  evidence.wrap = wrap;
  if (wrap.wrapTxHash) console.log(`wrap: ${wrap.route} tx=${wrap.wrapTxHash} ${EXPLORER}${wrap.wrapTxHash}`);

  const payeeBefore: bigint = await publicClient.readContract({
    address: SEPOLIA_TOKENS.USDC as `0x${string}`,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [resolved.address as `0x${string}`],
  });

  // Full executor: ENS re-resolution -> guardrails -> quote assertions
  // (routing/price-impact/Permit2 ceiling) -> swap -> pay simulation ->
  // pay -> registry record, with reconcile-before-retry on any failure.
  // Hedera leg (SETPAY_HEDERA=1): the decision audit publishes to HCS
  // after COMPLETED / on refusal, failure-isolated from settlement.
  const hedera = hederaContext();
  const settled = await executeDueInstalment({
    plan: executorPlanFromLocal(localPlan),
    guardrails,
    ledger,
    resolveEns: (name) => resolvePayeeName(name, publicClient),
    uniswap: { client: uniswapClient(), account, publicClient, walletClient },
    simulatePay,
    transferUsdc,
    getReceipt,
    getPayeeUsdcBalance,
    store: new FileSettlementStore(paths.settlements),
    registry,
    wrapTxHash: wrap.wrapTxHash,
    hederaScheduleId: localPlan.hedera?.scheduleId,
    hederaAudit: hedera ? createHederaAuditHook(hedera.deps) : undefined,
    refreshState: async () => {
      const fresh = registry.getPlan(planId);
      if (!fresh) return null;
      return {
        plan: executorPlanFromLocal(fresh),
        ledger: {
          spentTodayUsdc: registry.spentSince(Date.now() - 24 * 3600 * 1000),
          paidUnderPlanUsdc: fresh.spentUsdc,
        },
      };
    },
    log: jsonLog,
  });
  hedera?.close();

  // Public RPC reads can lag a block behind the receipt; re-read until the
  // payment is visible (bounded) so the evidence never prints a stale 0.
  let payeeAfter: bigint = payeeBefore;
  for (let attempt = 0; attempt < 6; attempt++) {
    payeeAfter = await publicClient.readContract({
      address: SEPOLIA_TOKENS.USDC as `0x${string}`,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [resolved.address as `0x${string}`],
    });
    if (payeeAfter > payeeBefore) break;
    await new Promise((r) => setTimeout(r, 2000));
  }

  evidence.settlement = {
    swapTxHash: settled.swapTxHash,
    swapExplorer: `${EXPLORER}${settled.swapTxHash}`,
    payTxHash: settled.payTxHash,
    payExplorer: `${EXPLORER}${settled.payTxHash}`,
    instalmentIndex: settled.instalmentIndex,
    routing: settled.routing,
    priceImpact: settled.priceImpact,
    resolvedPayee: settled.resolvedPayee,
    resolvedVia: settled.resolvedVia,
    resultHash: settled.record.resultHash,
    amountPaidUsdc: formatUnits(settled.amountPaidUsdc, 6),
    payeeUsdcBefore: formatUnits(payeeBefore, 6),
    payeeUsdcAfter: formatUnits(payeeAfter, 6),
    hedera: settled.record.hedera
      ? {
          ...settled.record.hedera,
          ...(settled.record.hedera.hcsTx ? { hcsHashscan: hashscanTx(settled.record.hedera.hcsTx) } : {}),
          ...(settled.record.hedera.scheduleId
            ? { scheduleHashscan: hashscanSchedule(settled.record.hedera.scheduleId) }
            : {}),
        }
      : null,
    note: "Sepolia testnet: pool price is unrealistic; instalment size is tiny by design. Amounts are testnet tokens.",
  };
  console.log(`swap tx: ${settled.swapTxHash} ${EXPLORER}${settled.swapTxHash}`);
  console.log(`pay tx:  ${settled.payTxHash} ${EXPLORER}${settled.payTxHash}`);
  console.log(`payee USDC: ${formatUnits(payeeBefore, 6)} -> ${formatUnits(payeeAfter, 6)}`);
  console.log(JSON.stringify(evidence, null, 2));
}

/**
 * Match an intent to a Lasna vault plan, creating one when none matches.
 * A funding blocker is reported explicitly and the caller continues on
 * local terms ("local" plan id) — settlement itself is Sepolia-side.
 */
async function discoverPlanId(
  intent: ReturnType<typeof parseIntent>,
  resolvedAddress: string,
  accountAddress: string,
): Promise<{ planId: string; evidence: Record<string, unknown> }> {
  try {
    const lasna = lasnaClients();
    const plans = await readPlans(lasna.publicClient);
    const match = findMatchingPlan(intent, resolvedAddress, accountAddress, plans);
    if (match) {
      const planId = match.planId.toString();
      console.log(`plan: matched existing Lasna plan ${planId}`);
      return { planId, evidence: { source: "lasna-match", planId } };
    }
    const created = await createPlanForIntent({
      intent,
      resolvedPayee: resolvedAddress,
      payer: accountAddress,
      publicClient: lasna.publicClient,
      walletClient: lasna.walletClient,
      log: jsonLog,
    });
    const planId = created.planId.toString();
    console.log(`plan: created Lasna plan ${planId} tx=${created.createTxHash}`);
    return {
      planId,
      evidence: { source: "lasna-create", planId, createTxHash: created.createTxHash, depositTxHash: created.depositTxHash },
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log(`plan: Lasna create blocked (${reason}) — settling on local intent terms`);
    return { planId: "local", evidence: { source: "local-terms", blocker: reason } };
  }
}

/**
 * Record a subscription in the local plan book without settling it: the
 * watcher settles instalments as they come due. --due-now schedules
 * instalment 0 immediately (demo/video runs).
 */
async function cmdPlanCreate(sentence: string, dueNow: boolean) {
  const ctx = sepoliaClients();
  const { account, publicClient } = ctx;
  const intent = parseIntent(sentence);
  console.log(`intent: ${intent.summary}`);
  const resolved = await resolveIntentPayee(intent, publicClient);
  console.log(`payee: ${intent.payeeName ?? intent.payee} -> ${resolved.address} (via ${resolved.via})`);

  // ENSIP-31: surface the payee's payment preference at confirmation.
  // Preference informs; the subscriber's instruction governs.
  if (intent.payeeName) {
    const preference = await readPaymentPreference(intent.payeeName, publicClient);
    const note = describePaymentPreference(preference, {
      chainId: 11155111,
      token: intent.tokenSymbol === "USDC" ? "0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8" : null,
      tokenSymbol: intent.tokenSymbol,
    });
    console.log(`payment-preference: ${note}`);
  }

  const { planId, evidence: planEvidence } = await discoverPlanId(intent, resolved.address, account.address);

  const amountInPerInstalment = BigInt(process.env.AGENT_AMOUNT_IN_WEI ?? "2000000000000");
  const amountUsdc = intent.tokenSymbol === "USDC" ? intent.amountWei : parseUnits("5", 6);
  const { registry, paths } = openRegistry();
  let existing = registry.getPlan(planId);
  if (existing) {
    if (dueNow && existing.nextDueAt !== null && existing.nextDueAt > Date.now()) {
      throw new Error(
        `plan ${planId} already exists and instalment ${existing.paymentsDone} is not due until ${new Date(existing.nextDueAt).toISOString()} — use a different amount/sentence for a fresh due-now plan`,
      );
    }
    // Hedera leg backfill: an existing plan without an HSS trigger gets
    // one for its next instalment (failure-isolated, recorded on plan).
    const hederaExisting = hederaContext();
    try {
      if (hederaExisting && !existing.hedera?.scheduleId && existing.status === "active" && existing.nextDueAt !== null) {
        await maybeScheduleHederaTrigger(registry, planId, existing.nextDueAt, hederaExisting);
        existing = registry.getPlan(planId) ?? existing;
      }
    } finally {
      hederaExisting?.close();
    }
    console.log(`registry: plan ${planId} already recorded (${existing.paymentsDone}/${existing.payments} settled, status ${existing.status})`);
    console.log(
      JSON.stringify(
        {
          agent: account.address,
          sentence,
          resolvedPayee: resolved,
          plan: planEvidence,
          registry: {
            planId: existing.planId,
            status: existing.status,
            paymentsDone: existing.paymentsDone,
            payments: existing.payments,
            spentUsdc: formatUnits(existing.spentUsdc, 6),
            ceilingUsdc: formatUnits(existing.ceiling.ceilingUsdc, 6),
            nextDueAt: existing.nextDueAt,
            dueNow: existing.nextDueAt !== null && existing.nextDueAt <= Date.now(),
            hedera: existing.hedera ?? null,
          },
          stateFile: paths.plans,
        },
        null,
        2,
      ),
    );
    return;
  }

  let localPlan = registry.createPlan({
    intent,
    resolvedPayee: resolved.address,
    payer: account.address,
    ceiling: approveCeiling({
      amountUsdc,
      payments: intent.payments,
      tokenOut: SEPOLIA_TOKENS.USDC,
      spender: SEPOLIA_UNIVERSAL_ROUTER_2_1_2,
      approvedAt: Date.now(),
    }),
    tokenIn: SEPOLIA_TOKENS.WETH,
    amountInPerInstalment,
    amountUsdc,
    planId,
    onChainPlanId: planId === "local" ? undefined : planId,
    firstDueAt: dueNow ? Date.now() : undefined,
  });
  // Hedera leg: schedule the HSS trigger for instalment 0's due time
  // (due-now plans schedule ~120 s out; see scheduleInstalmentTrigger).
  const hedera = hederaContext();
  try {
    await maybeScheduleHederaTrigger(registry, planId, localPlan.instalments[0]?.dueAt ?? Date.now(), hedera);
  } finally {
    hedera?.close();
  }
  localPlan = registry.getPlan(planId) ?? localPlan;
  console.log(
    `registry: plan ${planId} recorded (ceiling ${formatUnits(localPlan.ceiling.ceilingUsdc, 6)} USDC approved, pay per use; instalment 0 due ${localPlan.nextDueAt !== null ? new Date(localPlan.nextDueAt).toISOString() : "never"})`,
  );
  console.log(
    JSON.stringify(
      {
        agent: account.address,
        sentence,
        intent: { ...intent, amountWei: intent.amountWei.toString() },
        resolvedPayee: resolved,
        plan: planEvidence,
        registry: {
          planId: localPlan.planId,
          status: localPlan.status,
          paymentsDone: localPlan.paymentsDone,
          payments: localPlan.payments,
          amountUsdc: formatUnits(localPlan.amountUsdc, 6),
          amountInPerInstalmentWei: localPlan.amountInPerInstalment.toString(),
          ceilingUsdc: formatUnits(localPlan.ceiling.ceilingUsdc, 6),
          nextDueAt: localPlan.nextDueAt,
          dueNow,
          hedera: localPlan.hedera ?? null,
        },
        stateFile: paths.plans,
        next: "run: node dist/cli.js watch --iterations 2",
      },
      null,
      2,
    ),
  );
}

/**
 * Watch loop: poll the local registry for due instalments and settle
 * agent-payer plans through the executor (requireDue). The Lasna tick is
 * observed read-only for logging; settlement is registry-driven, and
 * foreign-payer plans (legacy #1) are skipped, never touched.
 */
async function cmdWatch(iterations: number, intervalMs: number) {
  const ctx = sepoliaClients();
  const { account, publicClient, walletClient } = ctx;
  const { registry, paths } = openRegistry();
  const wiring = settlementWiring(ctx);
  const lasna = lasnaClients();

  console.log(`watch: agent ${account.address}, state ${paths.plans}, settlements ${paths.settlements}`);
  console.log(`watch: kill switch ${killSwitchActive() ? "ON (settlement paused, watcher running)" : "off"}`);
  const hedera = hederaContext();
  console.log(`watch: hedera leg ${hedera ? "ON (HCS audit per decision, failure-isolated)" : "off (SETPAY_HEDERA=1 to enable)"}`);

  const results = await runWatch(
    {
      registry,
      agentAddress: account.address,
      guardrails: guardrailsFromEnv,
      killSwitch: killSwitchActive,
      store: new FileSettlementStore(paths.settlements),
      resolveEns: (name) => resolvePayeeName(name, publicClient),
      uniswap: { client: uniswapClient(), account, publicClient, walletClient },
      simulatePay: wiring.simulatePay,
      transferUsdc: wiring.transferUsdc,
      getReceipt: wiring.getReceipt,
      getPayeeUsdcBalance: wiring.getPayeeUsdcBalance,
      hederaAudit: hedera ? createHederaAuditHook(hedera.deps) : undefined,
      ensureFunding: async (plan) => {
        const wrap = await ensureWeth(plan.amountInPerInstalment, ctx);
        jsonLog({ event: "watch-funding", planId: plan.planId, route: wrap.route, wrapTxHash: wrap.wrapTxHash });
        if (wrap.wrapTxHash) console.log(`wrap: ${wrap.route} tx=${wrap.wrapTxHash} ${EXPLORER}${wrap.wrapTxHash}`);
        return { wrapTxHash: wrap.wrapTxHash };
      },
      observe: async () => {
        const { tick, due } = await readDuePlanIds(lasna.publicClient);
        jsonLog({
          event: "lasna-tick",
          tick: tick.toString(),
          dueOnChain: due.map((d) => d.toString()),
          note: "read-only observation; settlement is driven by the local registry",
        });
      },
      log: jsonLog,
    },
    { iterations, intervalMs },
  );

  hedera?.close();
  const settled = results.flatMap((r) => r.settled);
  for (const s of settled) {
    console.log(`settled ${s.instalmentKey}: swap ${s.swapTxHash} ${EXPLORER}${s.swapTxHash}`);
    console.log(`settled ${s.instalmentKey}: pay  ${s.payTxHash} ${EXPLORER}${s.payTxHash}`);
    console.log(`settled ${s.instalmentKey}: resultHash ${s.resultHash} routing ${s.routing} priceImpact ${s.priceImpact}`);
    if (s.hedera?.hcsTx) {
      console.log(`settled ${s.instalmentKey}: hedera HCS audit seq ${s.hedera.hcsSequence} tx ${s.hedera.hcsTx} ${hashscanTx(s.hedera.hcsTx)} (receipt: ${s.hedera.receiptStatus ?? "n/a"})`);
    } else if (s.hedera) {
      console.log(`settled ${s.instalmentKey}: hedera audit not published: ${s.hedera.errors.join("; ")}`);
    }
  }
  console.log(
    JSON.stringify(
      {
        polls: results.length,
        settled: settled.map((s) => ({
          ...s,
          swapExplorer: `${EXPLORER}${s.swapTxHash}`,
          payExplorer: `${EXPLORER}${s.payTxHash}`,
        })),
        refused: results.flatMap((r) => r.refused),
        failed: results.flatMap((r) => r.failed),
        skipped: results.flatMap((r) => r.skipped),
      },
      null,
      2,
    ),
  );
}

/** Hedera leg state: balances, HSS dueCount, HCS sequences, SPRC status. */
async function cmdHederaStatus() {
  const hedera = hederaContext(true);
  if (!hedera) throw new Error("hedera context unavailable");
  try {
    const config = hederaConfigFromEnv();
    const status = await readHederaStatus({
      evm: hedera.deps.evm,
      mirrorBase: config.mirrorBase,
      receiptTokenId: config.receiptTokenId,
    });
    console.log(
      JSON.stringify(
        {
          ...status,
          contractHashscan: hashscanContract(status.contractId),
          topicHashscan: hashscanTopic(status.topicId),
          note: "Hedera testnet. HTS SPRC receipt token 0.0.11732424 live; one receipt transfer per completed settlement.",
        },
        null,
        2,
      ),
    );
  } finally {
    hedera.close();
  }
}

/**
 * Publish the HCS decision audit for an existing settlement record
 * (backfill / live-proof path), record the evidence on the record, and
 * read the message back from the mirror node to verify its content.
 */
async function cmdHederaAudit(planId: string, index: number, opts: { wrap?: string; schedule?: string; code?: string }) {
  const { registry, paths } = openRegistry();
  const store = new FileSettlementStore(paths.settlements);
  const key = instalmentKey(planId, index);
  const record = store.get(key);
  if (!record) throw new Error(`no settlement record ${key} in ${paths.settlements} — settle the instalment first`);
  if (record.status !== "COMPLETED" && record.status !== "GUARDRAIL_REFUSED" && record.status !== "FAILED") {
    throw new Error(`settlement ${key} is ${record.status} — audit publishes on COMPLETED or a guardrail refusal`);
  }
  if (opts.wrap && !record.wrapTxHash) record.wrapTxHash = opts.wrap;
  const plan = registry.getPlan(planId);
  const scheduleId = opts.schedule ?? plan?.hedera?.scheduleId ?? record.hedera?.scheduleId;

  const hedera = hederaContext(true);
  if (!hedera) throw new Error("hedera context unavailable");
  try {
    const balanceBefore = await hedera.deps.sdk.operatorBalanceHbar();
    await publishHederaAudit({
      record,
      hook: createHederaAuditHook(hedera.deps),
      guardrailCode: opts.code,
      scheduleId,
      store,
      log: jsonLog,
    });
    const balanceAfter = await hedera.deps.sdk.operatorBalanceHbar();
    const saved = store.get(key);
    if (!saved?.hedera?.hcsSequence) {
      console.log(
        JSON.stringify(
          { instalmentKey: key, published: false, hedera: saved?.hedera ?? null, hbarBefore: balanceBefore, hbarAfter: balanceAfter },
          null,
          2,
        ),
      );
      throw new Error(`HCS audit for ${key} did not publish: ${(saved?.hedera?.errors ?? []).join("; ")}`);
    }
    // Verify on the judge-visible surface: mirror-node read-back.
    let mirrorCheck: Record<string, unknown> | null = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const readBack = await readAuditMessage({ topicId: hedera.deps.topicId, sequence: saved.hedera.hcsSequence });
        const msg = readBack.message;
        mirrorCheck = {
          consensusTimestamp: readBack.consensusTimestamp,
          planId: msg.plan?.planId,
          instalmentIndex: msg.plan?.instalmentIndex,
          decision: msg.decision,
          swapTx: msg.settlement?.swapTx ?? null,
          payTx: msg.settlement?.payTx ?? null,
          resultHash: msg.settlement?.resultHash ?? null,
          matchesRecord:
            String(msg.plan?.planId) === record.planId &&
            Number(msg.plan?.instalmentIndex) === record.instalmentIndex &&
            (record.status !== "COMPLETED" ||
              (msg.settlement?.swapTx === record.swapTxHash && msg.settlement?.payTx === record.payTxHash)),
        };
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    console.log(
      JSON.stringify(
        {
          instalmentKey: key,
          published: true,
          topicId: hedera.deps.topicId,
          hcsSequence: saved.hedera.hcsSequence,
          hcsTx: saved.hedera.hcsTx,
          hcsHashscan: saved.hedera.hcsTx ? hashscanTx(saved.hedera.hcsTx) : null,
          topicHashscan: hashscanTopic(hedera.deps.topicId),
          receiptStatus: saved.hedera.receiptStatus ?? null,
          errors: saved.hedera.errors,
          hbarBefore: balanceBefore,
          hbarAfter: balanceAfter,
          hbarSpent: Number((balanceBefore - balanceAfter).toFixed(8)),
          mirrorReadBack: mirrorCheck,
          auditInput: hederaAuditInputFromRecord(record, { scheduleId, decidedAt: Date.now() }),
        },
        null,
        2,
      ),
    );
  } finally {
    hedera.close();
  }
}

/**
 * Schedule the HSS instalment trigger for a plan's next instalment.
 * Default due time = the instalment's registry dueAt; --in-seconds
 * overrides it (demo/video pattern: trigger ~120 s out so the HSS
 * execution is observable live). --wait polls dueCount until HSS
 * executes the scheduled ping, then prints mirror-node proof.
 */
async function cmdHederaSchedule(planId: string, opts: { inSeconds?: number; wait: boolean }) {
  const { registry } = openRegistry();
  const plan = registry.getPlan(planId);
  if (!plan) throw new Error(`plan ${planId} not found in the registry`);
  const next = plan.instalments.find((i) => i.index === plan.paymentsDone);
  const dueAtMs = opts.inSeconds !== undefined ? Date.now() + opts.inSeconds * 1000 : (next?.dueAt ?? plan.nextDueAt);
  if (dueAtMs === null || dueAtMs === undefined) throw new Error(`plan ${planId} has no next instalment due time`);

  const hedera = hederaContext(true);
  if (!hedera) throw new Error("hedera context unavailable");
  try {
    const balanceBefore = await hedera.deps.sdk.operatorBalanceHbar();
    const dueBefore = await hedera.deps.evm.dueCount();
    const result = await scheduleInstalmentTrigger({ evm: hedera.deps.evm, dueAtMs, log: jsonLog });
    registry.recordHederaSchedule(planId, result.record);
    if (!result.ok || !result.record.scheduleId || result.expirySecond === undefined) {
      console.log(JSON.stringify({ planId, scheduled: false, hedera: result.record }, null, 2));
      throw new Error(`HSS schedule for plan ${planId} failed: ${result.record.errors.join("; ")}`);
    }
    const scheduleId = result.record.scheduleId;
    const expirySecond = result.expirySecond;
    console.log(`hedera: schedule ${scheduleId} created, executes at ${new Date(expirySecond * 1000).toISOString()} ${hashscanSchedule(scheduleId)}`);

    let execution: Record<string, unknown> | null = null;
    if (opts.wait) {
      const deadline = Date.now() + 8 * 60_000;
      let due = dueBefore;
      while (Date.now() < deadline) {
        due = await hedera.deps.evm.dueCount();
        jsonLog({ event: "hedera-schedule-wait", scheduleId, dueCount: due.toString(), dueBefore: dueBefore.toString() });
        if (due > dueBefore) break;
        await new Promise((r) => setTimeout(r, 10_000));
      }
      if (due <= dueBefore) throw new Error(`scheduled call ${scheduleId} did not execute within the wait window (dueCount still ${due})`);
      const proof = await readScheduleExecution({ scheduleId, expirySecond });
      execution = {
        dueCountBefore: dueBefore.toString(),
        dueCountAfter: due.toString(),
        lastDueAt: (await hedera.deps.evm.lastDueAt()).toString(),
        ...proof,
      };
    }
    const balanceAfter = await hedera.deps.sdk.operatorBalanceHbar();
    console.log(
      JSON.stringify(
        {
          planId,
          instalmentIndex: plan.paymentsDone,
          scheduled: true,
          scheduleId,
          scheduleTx: result.record.scheduleTx,
          scheduleTxHashscan: result.record.scheduleTx ? hashscanTx(result.record.scheduleTx) : null,
          scheduleHashscan: hashscanSchedule(scheduleId),
          expirySecond,
          expiryIso: new Date(expirySecond * 1000).toISOString(),
          execution,
          hbarBefore: balanceBefore,
          hbarAfter: balanceAfter,
          hbarSpentOperator: Number((balanceBefore - balanceAfter).toFixed(8)),
          note: "Execution is paid by the InstalmentTrigger contract balance (scheduleCall payer semantics), not the operator.",
        },
        null,
        2,
      ),
    );
  } finally {
    hedera.close();
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const sentence = rest.join(" ") || "pay 5 USDC to setpaydemo.eth every week, 4 times";
  switch (cmd) {
    case "parse":
      await cmdParse(sentence);
      break;
    case "ens-resolve":
      await cmdEnsResolve(rest[0] ?? "setpaydemo.eth");
      break;
    case "ens-register":
      if (!rest[0] || !rest[1]) throw new Error("usage: ens-register <label> <payeeAddress>");
      await cmdEnsRegister(rest[0], rest[1]);
      break;
    case "ens-repair": {
      if (!rest[0] || !rest[1]) throw new Error("usage: ens-repair <label> <payeeAddress>");
      const { account, publicClient, walletClient } = sepoliaClients();
      const repaired = await repairEnsV2Resolver({ label: rest[0], owner: account.address, payeeAddress: rest[1], publicClient, walletClient, log: jsonLog });
      console.log(JSON.stringify(repaired, null, 2));
      const resolved = await resolvePayeeName(`${rest[0]}.eth`, publicClient);
      console.log(`resolve check: ${resolved.name} -> ${resolved.address} (via ${resolved.via})`);
      break;
    }
    case "plans":
      await cmdPlans();
      break;
    case "quote":
      await cmdQuote();
      break;
    case "demo":
      await runDemo(sentence, true);
      break;
    case "run-once":
      await runDemo(sentence, true);
      break;
    case "plan-create": {
      const dueNow = rest.includes("--due-now");
      const planSentence = rest.filter((a) => a !== "--due-now").join(" ") || "pay 5 USDC to setpaydemo.eth every week, 4 times";
      await cmdPlanCreate(planSentence, dueNow);
      break;
    }
    case "watch": {
      const iterIdx = rest.indexOf("--iterations");
      const intervalIdx = rest.indexOf("--interval-ms");
      await cmdWatch(
        iterIdx >= 0 ? Number(rest[iterIdx + 1] ?? 1) : Number.POSITIVE_INFINITY,
        intervalIdx >= 0 ? Number(rest[intervalIdx + 1] ?? 30_000) : 30_000,
      );
      break;
    }
    case "hedera-status":
      await cmdHederaStatus();
      break;
    case "hedera-audit": {
      if (!rest[0] || rest[1] === undefined) throw new Error("usage: hedera-audit <planId> <index> [--wrap <hash>] [--schedule <id>] [--code <CODE>]");
      const flag = (name: string) => {
        const i = rest.indexOf(name);
        return i >= 0 ? rest[i + 1] : undefined;
      };
      await cmdHederaAudit(rest[0], Number(rest[1]), { wrap: flag("--wrap"), schedule: flag("--schedule"), code: flag("--code") });
      break;
    }
    case "hedera-schedule": {
      if (!rest[0]) throw new Error("usage: hedera-schedule <planId> [--in-seconds N] [--wait]");
      const inIdx = rest.indexOf("--in-seconds");
      await cmdHederaSchedule(rest[0], {
        inSeconds: inIdx >= 0 ? Number(rest[inIdx + 1]) : undefined,
        wait: rest.includes("--wait"),
      });
      break;
    }
    default:
      console.log("usage: setpay-agent <parse|ens-resolve|ens-register|plans|quote|demo|run-once|plan-create|watch|hedera-status|hedera-audit|hedera-schedule> [args]");
      process.exitCode = 2;
  }
}

main().catch((err) => {
  if (err instanceof ParseRejection || err instanceof EnsRejection || err instanceof GuardrailRejection) {
    console.error(`rejected: ${err.message}`);
  } else {
    console.error(err instanceof Error ? err.message : String(err));
  }
  process.exitCode = 1;
});
