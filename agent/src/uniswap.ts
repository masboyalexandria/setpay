// SetPay Agent — Uniswap API settlement client (Ethereum Sepolia, CLASSIC routing).
//
// Flow per instalment (BUILD-SPEC §2.4 + §11.2), verified live on Sepolia
// during the 4 Dec 2026 spike (swap tx 0x80abb129…2f80):
//   POST /check_approval -> (approval tx if returned)
//   -> POST /quote -> routing assertion -> Permit2 EIP-712 signature when
//      permitData is present (signature + permitData always paired)
//   -> POST /swap -> validate tx (non-empty data, allowlisted router,
//      data never modified) -> eth_call simulation -> broadcast -> receipt.
//
// Hard rules enforced here:
// - Headers are exactly: x-api-key, Content-Type: application/json,
//   Accept: application/json, x-universal-router-version: 2.1.2,
//   X-Agent-Info (AI-agent attribution). Permit2 stays ON (no opt-out header).
// - Routing: CLASSIC / WRAP / UNWRAP proceed to /swap. DUTCH_V2 / DUTCH_V3
//   (UniswapX) are rejected explicitly — UniswapX has no testnet fillers, so
//   an order quote is never sent to /swap. The gasless /order path is a
//   mainnet-only route and is documented, not executed, on testnet.
// - A quote older than 30 seconds is refreshed, never broadcast.
// - Only UpstreamTimeoutError is retried with identical parameters;
//   429 backs off. Swap calldata is broadcast byte-for-byte as returned.

export const UNISWAP_API_BASE = "https://trade-api.gateway.uniswap.org/v1";
export const SEPOLIA_CHAIN_ID = 11155111;

/** Sepolia token addresses verified on-chain via symbol()/decimals() (2 Dec 2026). */
export const SEPOLIA_TOKENS = {
  WETH: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
  USDC: "0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8",
  NATIVE_ETH: "0x0000000000000000000000000000000000000000",
} as const;

/**
 * Universal Router 2.1.2 on Sepolia. Cross-checked three ways:
 * Uniswap Supported Chains page (1 Dec 2026), the Permit2 spender inside the
 * live quote's permitData, and the `to` of the live /swap response (4 Dec).
 * Permit2 is the canonical cross-chain deployment.
 */
export const SEPOLIA_UNIVERSAL_ROUTER_2_1_2 = "0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3";
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

export const QUOTE_MAX_AGE_MS = 30_000;

export class UniswapApiError extends Error {
  status: number;
  errorCode?: string;
  constructor(message: string, status: number, errorCode?: string) {
    super(message);
    this.name = "UniswapApiError";
    this.status = status;
    this.errorCode = errorCode;
  }
}

export class RoutingRejection extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoutingRejection";
  }
}

export interface ApprovalTx {
  to: string;
  data: string;
  value?: string;
}

export interface QuoteResponse {
  routing: string;
  quote: Record<string, any>;
  permitData: Record<string, any> | null;
  fetchedAt: number;
}

export interface SwapTxRequest {
  to: string;
  data: string;
  value?: string;
}

export interface UniswapClient {
  getTokens(chainId: number): Promise<any>;
  checkApproval(args: { token: string; amount: string; walletAddress: string; chainId: number }): Promise<{ approval: ApprovalTx | null; cancel: ApprovalTx | null }>;
  quote(args: {
    tokenIn: string;
    tokenOut: string;
    amount: string;
    swapper: string;
    chainId: number;
    slippageTolerance?: number;
  }): Promise<QuoteResponse>;
  swap(args: { quote: Record<string, any>; signature?: string; permitData?: Record<string, any> | null }): Promise<SwapTxRequest>;
}

export interface UniswapClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createUniswapClient(opts: UniswapClientOptions): UniswapClient {
  const baseUrl = opts.baseUrl ?? UNISWAP_API_BASE;
  const fetchFn = opts.fetchFn ?? fetch;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  if (!opts.apiKey) throw new Error("Uniswap API key is required (read it from the key file, never hardcode it)");

  const headers: Record<string, string> = {
    "x-api-key": opts.apiKey,
    "Content-Type": "application/json",
    Accept: "application/json",
    "x-universal-router-version": "2.1.2",
    "X-Agent-Info": "SetPayAgent/0.1.0 (ETHGlobal Agentic Markets; AI agent)",
  };

  async function request(path: string, body: unknown, attempt = 0): Promise<any> {
    const res = await fetchFn(baseUrl + path, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* non-JSON body handled below */
    }
    if (!res.ok) {
      const errorCode: string | undefined = json?.errorCode;
      // The only error safe to retry unchanged.
      if (errorCode === "UpstreamTimeoutError" && attempt < 2) {
        await sleep(500 * (attempt + 1));
        return request(path, body, attempt + 1);
      }
      if (res.status === 429 && attempt < 3) {
        await sleep(1000 * (attempt + 1));
        return request(path, body, attempt + 1);
      }
      throw new UniswapApiError(
        `Uniswap API ${path} failed: HTTP ${res.status}${errorCode ? ` (${errorCode})` : ""}${json?.detail ? ` — ${json.detail}` : ""}`,
        res.status,
        errorCode,
      );
    }
    return json;
  }

  return {
    async getTokens(chainId) {
      const res = await fetchFn(`${baseUrl}/tokens?chainId=${chainId}`, { headers });
      if (!res.ok) throw new UniswapApiError(`Uniswap API /tokens failed: HTTP ${res.status}`, res.status);
      return res.json();
    },

    async checkApproval({ token, amount, walletAddress, chainId }) {
      const json = await request("/check_approval", { token, amount, walletAddress, chainId });
      return { approval: json.approval ?? null, cancel: json.cancel ?? null };
    },

    async quote({ tokenIn, tokenOut, amount, swapper, chainId, slippageTolerance = 0.5 }) {
      const fetchedAt = now();
      const json = await request("/quote", {
        type: "EXACT_INPUT",
        amount,
        tokenInChainId: chainId,
        tokenOutChainId: chainId,
        tokenIn,
        tokenOut,
        swapper,
        slippageTolerance,
      });
      return { routing: json.routing, quote: json.quote, permitData: json.permitData ?? null, fetchedAt };
    },

    async swap({ quote, signature, permitData }) {
      // signature and permitData are a pair: one without the other is a bug.
      if (permitData && !signature) throw new Error("permitData present but signature missing — refusing to call /swap");
      if (signature && !permitData) throw new Error("signature present but permitData missing — refusing to call /swap");
      const body: Record<string, any> = { quote };
      if (permitData && signature) {
        body.signature = signature;
        body.permitData = permitData;
      }
      const json = await request("/swap", body);
      const tx = json.swap ?? json.transaction ?? json;
      if (!tx?.to || !tx?.data) throw new UniswapApiError("Uniswap API /swap returned no transaction", 200);
      return { to: tx.to, data: tx.data, value: tx.value ?? "0x0" };
    },
  };
}

/** Assert the routing is executable on Sepolia via /swap. Throws RoutingRejection otherwise. */
export function assertExecutableRouting(routing: string): void {
  if (routing === "CLASSIC" || routing === "WRAP" || routing === "UNWRAP") return;
  if (routing === "DUTCH_V2" || routing === "DUTCH_V3") {
    throw new RoutingRejection(
      `routing ${routing} is a UniswapX order — UniswapX is not available on testnet; refusing to send an order quote to /swap`,
    );
  }
  if (routing === "BRIDGE") {
    throw new RoutingRejection("routing BRIDGE is cross-chain; SetPay Agent settles single-chain on Sepolia");
  }
  throw new RoutingRejection(`unknown routing "${routing}" — refusing to proceed`);
}

/** Convert decimal-string integers in Permit2 typed-data values to bigint for viem. */
export function convertTypedDataValues(value: any): any {
  if (Array.isArray(value)) return value.map(convertTypedDataValues);
  if (value && typeof value === "object") {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) out[k] = convertTypedDataValues(v);
    return out;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  return value;
}

/** The API's permitData omits primaryType; PermitSingle is the Permit2 spend type. */
export function permitPrimaryType(permitData: Record<string, any>): string {
  if (permitData.primaryType) return permitData.primaryType;
  const types = permitData.types ?? {};
  if (types.PermitSingle) return "PermitSingle";
  const first = Object.keys(types).find((k) => k !== "EIP712Domain");
  if (!first) throw new Error("permitData has no signable primary type");
  return first;
}

export interface ExecuteSwapArgs {
  client: UniswapClient;
  /** viem Account (signs Permit2 typed data). */
  account: any;
  /** viem PublicClient (eth_call simulation + receipts). */
  publicClient: any;
  /** viem WalletClient bound to `account`. */
  walletClient: any;
  tokenIn: string;
  tokenOut: string;
  /** Amount in tokenIn smallest units. */
  amountIn: bigint;
  chainId?: number;
  /** Routers a swap tx may target. Defaults to Universal Router 2.1.2 Sepolia. */
  routerAllowlist?: string[];
  /**
   * Pre-broadcast quote assertion (settlement guardrails, BUILD-SPEC §12.1.2-3):
   * invoked after the routing assertion and BEFORE Permit2 signing, /swap,
   * simulation, or broadcast. Throwing here aborts the swap with nothing
   * signed or sent — this is where price-impact, quote↔plan consistency,
   * and Permit2-ceiling checks live.
   */
  assertQuote?: (ctx: {
    routing: string;
    quote: Record<string, any>;
    permitData: Record<string, any> | null;
    tokenIn: string;
    tokenOut: string;
    amountIn: bigint;
    swapper: string;
    fetchedAt: number;
  }) => void | Promise<void>;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
}

export interface ExecuteSwapResult {
  swapTxHash: string;
  approvalTxHash?: string;
  routing: string;
  amountOut: string;
  priceImpact?: number;
}

/**
 * Execute one swap end-to-end: approval (if needed) -> fresh quote ->
 * Permit2 signature -> /swap -> simulation -> broadcast -> receipt.
 * Swap calldata is broadcast exactly as the API returned it.
 */
export async function executeSwapViaApi(args: ExecuteSwapArgs): Promise<ExecuteSwapResult> {
  const chainId = args.chainId ?? SEPOLIA_CHAIN_ID;
  const now = args.now ?? Date.now;
  const log = args.log ?? (() => {});
  const allowlist = (args.routerAllowlist ?? [SEPOLIA_UNIVERSAL_ROUTER_2_1_2]).map((a) => a.toLowerCase());
  const swapper: string = args.account.address;
  let approvalTxHash: string | undefined;

  // 1. Approval state (Permit2 allowance for tokenIn).
  const { approval, cancel } = await args.client.checkApproval({
    token: args.tokenIn,
    amount: args.amountIn.toString(),
    walletAddress: swapper,
    chainId,
  });
  for (const [label, tx] of [["cancel", cancel], ["approval", approval]] as const) {
    if (!tx) continue;
    // An approval tx must target the token contract itself — nothing else.
    if (tx.to.toLowerCase() !== args.tokenIn.toLowerCase()) {
      throw new RoutingRejection(`${label} tx targets ${tx.to}, expected token ${args.tokenIn} — refusing to sign`);
    }
    const hash = await args.walletClient.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value ?? "0x0") });
    const receipt = await args.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${label} tx ${hash} reverted`);
    approvalTxHash = hash;
    log({ step: label, txHash: hash });
  }

  // 2. Quote, refreshed if it ever exceeds the 30-second freshness window.
  let quoteRes = await args.client.quote({
    tokenIn: args.tokenIn,
    tokenOut: args.tokenOut,
    amount: args.amountIn.toString(),
    swapper,
    chainId,
  });
  for (let refresh = 0; now() - quoteRes.fetchedAt > QUOTE_MAX_AGE_MS && refresh < 2; refresh++) {
    log({ step: "quote-refresh", ageMs: now() - quoteRes.fetchedAt });
    quoteRes = await args.client.quote({
      tokenIn: args.tokenIn,
      tokenOut: args.tokenOut,
      amount: args.amountIn.toString(),
      swapper,
      chainId,
    });
  }
  if (now() - quoteRes.fetchedAt > QUOTE_MAX_AGE_MS) {
    throw new Error("quote is stale (>30s) after refresh attempts — refusing to broadcast");
  }
  assertExecutableRouting(quoteRes.routing);
  log({
    step: "quote",
    routing: quoteRes.routing,
    amountOut: quoteRes.quote?.output?.amount,
    priceImpact: quoteRes.quote?.priceImpact,
  });
  // Guardrail assertion point: still nothing signed, nothing broadcast.
  await args.assertQuote?.({
    routing: quoteRes.routing,
    quote: quoteRes.quote,
    permitData: quoteRes.permitData,
    tokenIn: args.tokenIn,
    tokenOut: args.tokenOut,
    amountIn: args.amountIn,
    swapper,
    fetchedAt: quoteRes.fetchedAt,
  });

  // 3. Permit2 signature (paired with permitData, bound to this quote).
  let signature: string | undefined;
  if (quoteRes.permitData) {
    const pd = quoteRes.permitData;
    signature = await args.account.signTypedData({
      domain: pd.domain,
      types: pd.types,
      primaryType: permitPrimaryType(pd),
      message: convertTypedDataValues(pd.values),
    });
    log({ step: "permit-signed" });
  }

  // 4. Build the swap tx; validate before simulation. Data is never modified.
  const tx = await args.client.swap({ quote: quoteRes.quote, signature, permitData: quoteRes.permitData });
  if (!tx.data || tx.data === "0x") throw new RoutingRejection("/swap returned empty calldata — refusing to broadcast");
  // WRAP/UNWRAP transactions legitimately target the WETH contract itself
  // (deposit/withdraw), verified live 4 Dec 2026: the API's WRAP /swap tx
  // targets WETH, not the Universal Router. Allow exactly that target, and
  // only for those routings.
  const effectiveAllowlist = [...allowlist];
  if (quoteRes.routing === "WRAP") effectiveAllowlist.push(args.tokenOut.toLowerCase());
  if (quoteRes.routing === "UNWRAP") effectiveAllowlist.push(args.tokenIn.toLowerCase());
  if (!effectiveAllowlist.includes(tx.to.toLowerCase())) {
    throw new RoutingRejection(`swap tx targets ${tx.to}, not in router allowlist [${effectiveAllowlist.join(", ")}] — refusing to broadcast`);
  }

  // 5. Simulate with eth_call before broadcasting.
  await args.publicClient.call({
    account: swapper,
    to: tx.to,
    data: tx.data,
    value: BigInt(tx.value ?? "0x0"),
  });
  log({ step: "simulation-ok", to: tx.to });

  // 6. Broadcast exactly as returned; wait for the receipt.
  const hash = await args.walletClient.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value ?? "0x0") });
  const receipt = await args.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`swap tx ${hash} reverted`);
  log({ step: "swap", txHash: hash, blockNumber: receipt.blockNumber?.toString() });

  return {
    swapTxHash: hash,
    approvalTxHash,
    routing: quoteRes.routing,
    amountOut: quoteRes.quote?.output?.amount ?? "0",
    priceImpact: quoteRes.quote?.priceImpact,
  };
}
