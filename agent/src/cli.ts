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
//   watch [--iterations N]        poll due plans, dedup per (planId, tick)
//
// Secrets are read from files/env at runtime and never printed:
//   AGENT_KEY_FILE        (default ~/workspace/frantic-and-agents/ethglobal-agent-sepolia-key.txt)
//   UNISWAP_API_KEY_FILE  (default ~/workspace/ethglobal-agentic-markets/uniswap-api-key.txt)
//   UNISWAP_API_KEY       (env override)
// Guardrails: AGENT_DAILY_CAP_USDC (default 100), SETPAY_KILL_SWITCH=1.

import { createPublicClient, createWalletClient, http, parseUnits, formatUnits, formatEther, defineChain, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

import { parseIntent, ParseRejection } from "./parser.js";
import { createUniswapClient, executeSwapViaApi, SEPOLIA_TOKENS, SEPOLIA_UNIVERSAL_ROUTER_2_1_2 } from "./uniswap.js";
import {
  settleInstalment,
  executeDueInstalment,
  executorPlanFromLocal,
  InMemorySettlementStore,
  GuardrailRejection,
  type PlanTerms,
} from "./settle.js";
import { resolvePayeeName, registerEnsV2Name, repairEnsV2Resolver, EnsRejection } from "./ens.js";
import {
  readPlans,
  readDuePlanIds,
  findMatchingPlan,
  createPlanForIntent,
  DueDedup,
  PlanRegistry,
  FilePlanStore,
  approveCeiling,
  LASNA_RPC,
  LASNA_CHAIN_ID,
} from "./plans.js";

const SEPOLIA_RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const EXPLORER = "https://sepolia.etherscan.io/tx/";

function readSecretFile(envName: string, fallback: string): string {
  const path = process.env[envName] ?? fallback;
  return readFileSync(path.replace(/^~/, homedir()), "utf8").trim();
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
  let planId = "local";
  try {
    const lasna = lasnaClients();
    const plans = await readPlans(lasna.publicClient);
    const match = findMatchingPlan(intent, resolved.address, account.address, plans);
    if (match) {
      planId = match.planId.toString();
      console.log(`plan: matched existing Lasna plan ${planId}`);
      evidence.plan = { source: "lasna-match", planId };
    } else {
      const created = await createPlanForIntent({
        intent,
        resolvedPayee: resolved.address,
        payer: account.address,
        publicClient: lasna.publicClient,
        walletClient: lasna.walletClient,
        log: jsonLog,
      });
      planId = created.planId.toString();
      console.log(`plan: created Lasna plan ${planId} tx=${created.createTxHash}`);
      evidence.plan = { source: "lasna-create", planId, createTxHash: created.createTxHash, depositTxHash: created.depositTxHash };
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log(`plan: Lasna create blocked (${reason}) — settling on local intent terms`);
    evidence.plan = { source: "local-terms", blocker: reason };
  }

  const dailyCapUsdc = parseUnits(process.env.AGENT_DAILY_CAP_USDC ?? "100", 6);
  // 0.000002 WETH per instalment (quotes ~748 USDC testnet, impact 0.61%):
  // tiny by design — Sepolia pool prices are testnet artifacts, and the
  // agent's Sepolia ETH must stretch across demo/video runs.
  const amountInPerInstalment = BigInt(process.env.AGENT_AMOUNT_IN_WEI ?? "2000000000000");
  const amountUsdc = intent.tokenSymbol === "USDC" ? intent.amountWei : parseUnits("5", 6);

  // Durable plan book: paymentsDone/ledger persist across runs, so repeat
  // demo runs settle the NEXT instalment instead of re-paying instalment 0.
  const statePath =
    process.env.SETPAY_STATE_FILE ?? fileURLToPath(new URL("../.setpay-state.json", import.meta.url));
  const registry = new PlanRegistry(new FilePlanStore(statePath));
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
  const guardrails = { dailyCapUsdc, killSwitch: process.env.SETPAY_KILL_SWITCH === "1" };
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
  const simulatePay = async (to: string, amountUsdc: bigint) => {
    await publicClient.call({
      account: account.address as `0x${string}`,
      to: SEPOLIA_TOKENS.USDC as `0x${string}`,
      data: encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [to as `0x${string}`, amountUsdc] }),
    });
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
    store: new InMemorySettlementStore(),
    registry,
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
    note: "Sepolia testnet: pool price is unrealistic; instalment size is tiny by design. Amounts are testnet tokens.",
  };
  console.log(`swap tx: ${settled.swapTxHash} ${EXPLORER}${settled.swapTxHash}`);
  console.log(`pay tx:  ${settled.payTxHash} ${EXPLORER}${settled.payTxHash}`);
  console.log(`payee USDC: ${formatUnits(payeeBefore, 6)} -> ${formatUnits(payeeAfter, 6)}`);
  console.log(JSON.stringify(evidence, null, 2));
}

async function cmdWatch(iterations: number) {
  const { publicClient } = lasnaClients();
  const dedup = new DueDedup();
  for (let i = 0; i < iterations; i++) {
    const { tick, due } = await readDuePlanIds(publicClient);
    for (const planId of due) {
      if (dedup.claim(planId, tick)) {
        jsonLog({ event: "plan-due", planId: planId.toString(), tick: tick.toString() });
      }
    }
    if (due.length === 0) jsonLog({ event: "watch-poll", tick: tick.toString(), due: 0 });
    if (i + 1 < iterations) await new Promise((r) => setTimeout(r, 30_000));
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
    case "watch": {
      const idx = rest.indexOf("--iterations");
      await cmdWatch(idx >= 0 ? Number(rest[idx + 1] ?? 1) : Number.POSITIVE_INFINITY);
      break;
    }
    default:
      console.log("usage: setpay-agent <parse|ens-resolve|ens-register|plans|quote|demo|run-once|watch> [args]");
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
