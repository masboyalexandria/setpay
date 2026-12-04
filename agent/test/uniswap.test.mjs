import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createUniswapClient,
  executeSwapViaApi,
  assertExecutableRouting,
  RoutingRejection,
  SEPOLIA_UNIVERSAL_ROUTER_2_1_2,
} from "../dist/uniswap.js";

const WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
const USDC = "0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8";
const SWAPPER = "0xDa73D520b61D41629ae133F4cf0C1d563eD85123";

const permitData = {
  domain: { name: "Permit2", chainId: 11155111, verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3" },
  types: {
    EIP712Domain: [{ name: "name", type: "string" }],
    PermitSingle: [{ name: "spender", type: "address" }],
  },
  values: { spender: SEPOLIA_UNIVERSAL_ROUTER_2_1_2, sigDeadline: "1796319041" },
};

function fakeClient({ routing = "CLASSIC", withPermit = true, approval = null, swapTo = SEPOLIA_UNIVERSAL_ROUTER_2_1_2, fetchedAt = 1000 } = {}) {
  const calls = [];
  return {
    calls,
    async checkApproval() {
      calls.push("checkApproval");
      return { approval, cancel: null };
    },
    async quote() {
      calls.push("quote");
      return {
        routing,
        quote: { output: { amount: "3825314364" }, priceImpact: 1.15 },
        permitData: withPermit ? permitData : null,
        fetchedAt,
      };
    },
    async swap(args) {
      calls.push(["swap", args]);
      return { to: swapTo, data: "0x3593564cdeadbeef", value: "0x0" };
    },
  };
}

function fakeChain({ simFails = false } = {}) {
  const order = [];
  return {
    order,
    account: {
      address: SWAPPER,
      signTypedData: async (args) => {
        order.push(["sign", args.primaryType, typeof args.message.sigDeadline]);
        return "0xsig";
      },
    },
    publicClient: {
      call: async () => {
        order.push("simulate");
        if (simFails) throw new Error("execution reverted");
      },
      waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 42n }),
    },
    walletClient: {
      sendTransaction: async (tx) => {
        order.push(["broadcast", tx.to, tx.data]);
        return "0xtx";
      },
    },
  };
}

test("routing: CLASSIC/WRAP/UNWRAP pass; DUTCH (UniswapX) and unknown reject", () => {
  for (const r of ["CLASSIC", "WRAP", "UNWRAP"]) assertExecutableRouting(r);
  assert.throws(() => assertExecutableRouting("DUTCH_V2"), /UniswapX is not available on testnet/);
  assert.throws(() => assertExecutableRouting("DUTCH_V3"), RoutingRejection);
  assert.throws(() => assertExecutableRouting("SOMETHING_ELSE"), /unknown routing/);
});

test("happy path: approval-free quote -> Permit2 sign (PermitSingle, bigint values) -> simulate -> broadcast exact data", async () => {
  const client = fakeClient();
  const chain = fakeChain();
  const res = await executeSwapViaApi({
    client,
    ...chain,
    tokenIn: WETH,
    tokenOut: USDC,
    amountIn: 10_000_000_000_000n,
    now: () => 1000,
  });
  assert.equal(res.swapTxHash, "0xtx");
  assert.equal(res.amountOut, "3825314364");
  assert.deepEqual(chain.order[0], ["sign", "PermitSingle", "bigint"]);
  assert.equal(chain.order[1], "simulate");
  assert.deepEqual(chain.order[2], ["broadcast", SEPOLIA_UNIVERSAL_ROUTER_2_1_2, "0x3593564cdeadbeef"]);
  const swapArgs = client.calls.find((c) => Array.isArray(c) && c[0] === "swap")[1];
  assert.equal(swapArgs.signature, "0xsig");
  assert.equal(swapArgs.permitData, permitData); // signature+permitData paired
});

test("permitData null: proceeds without signature", async () => {
  const client = fakeClient({ withPermit: false });
  const chain = fakeChain();
  await executeSwapViaApi({ client, ...chain, tokenIn: WETH, tokenOut: USDC, amountIn: 1n, now: () => 1000 });
  const swapArgs = client.calls.find((c) => Array.isArray(c) && c[0] === "swap")[1];
  assert.equal(swapArgs.signature, undefined);
  assert.equal(chain.order.some((o) => Array.isArray(o) && o[0] === "sign"), false);
});

test("stale quote (>30s) is refreshed before signing", async () => {
  const NOW = 1000 + 31_000;
  const client = fakeClient({ fetchedAt: 1000 }); // first quote is 31s old at NOW
  const origQuote = client.quote.bind(client);
  let quoteCalls = 0;
  client.quote = async () => {
    quoteCalls++;
    const q = await origQuote();
    return quoteCalls === 1 ? q : { ...q, fetchedAt: NOW }; // refresh returns a fresh quote
  };
  const chain = fakeChain();
  await executeSwapViaApi({ client, ...chain, tokenIn: WETH, tokenOut: USDC, amountIn: 1n, now: () => NOW });
  assert.ok(quoteCalls >= 2, `expected a refresh quote, got ${quoteCalls} quote calls`);
});

test("DUTCH routing rejects before /swap is called", async () => {
  const client = fakeClient({ routing: "DUTCH_V3" });
  const chain = fakeChain();
  await assert.rejects(
    executeSwapViaApi({ client, ...chain, tokenIn: WETH, tokenOut: USDC, amountIn: 1n, now: () => 1000 }),
    RoutingRejection,
  );
  assert.equal(client.calls.some((c) => Array.isArray(c) && c[0] === "swap"), false);
});

test("swap tx to a non-allowlisted router rejects before broadcast", async () => {
  const client = fakeClient({ swapTo: "0x3333333333333333333333333333333333333333" });
  const chain = fakeChain();
  await assert.rejects(
    executeSwapViaApi({ client, ...chain, tokenIn: WETH, tokenOut: USDC, amountIn: 1n, now: () => 1000 }),
    /not in router allowlist/,
  );
  assert.equal(chain.order.some((o) => Array.isArray(o) && o[0] === "broadcast"), false);
});

test("simulation failure blocks broadcast", async () => {
  const client = fakeClient();
  const chain = fakeChain({ simFails: true });
  await assert.rejects(
    executeSwapViaApi({ client, ...chain, tokenIn: WETH, tokenOut: USDC, amountIn: 1n, now: () => 1000 }),
    /reverted/,
  );
  assert.equal(chain.order.some((o) => Array.isArray(o) && o[0] === "broadcast"), false);
});

test("approval tx targeting a non-token contract is refused", async () => {
  const client = fakeClient({ approval: { to: "0x4444444444444444444444444444444444444444", data: "0x095ea7b3", value: "0x0" } });
  const chain = fakeChain();
  await assert.rejects(
    executeSwapViaApi({ client, ...chain, tokenIn: WETH, tokenOut: USDC, amountIn: 1n, now: () => 1000 }),
    /expected token/,
  );
});

test("client headers are exact and Permit2 stays on (no opt-out header)", async () => {
  let seenHeaders;
  const fetchFn = async (_url, init) => {
    seenHeaders = init.headers;
    return { ok: true, status: 200, json: async () => ({ routing: "CLASSIC", quote: {}, permitData: null }) };
  };
  const client = createUniswapClient({ apiKey: "test-key", fetchFn, now: () => 0 });
  await client.quote({ tokenIn: WETH, tokenOut: USDC, amount: "1", swapper: SWAPPER, chainId: 11155111 });
  assert.equal(seenHeaders["x-api-key"], "test-key");
  assert.equal(seenHeaders["Content-Type"], "application/json");
  assert.equal(seenHeaders["Accept"], "application/json");
  assert.equal(seenHeaders["x-universal-router-version"], "2.1.2");
  assert.match(seenHeaders["X-Agent-Info"], /SetPayAgent/);
  assert.equal("x-permit2-enabled" in seenHeaders, false);
  assert.equal("x-permit2-disabled" in seenHeaders, false);
});

test("only UpstreamTimeoutError is retried unchanged; NoRouteFoundError is not", async () => {
  let calls = 0;
  const fetchTimeout = async () => {
    calls++;
    if (calls < 3) return { ok: false, status: 504, json: async () => ({ errorCode: "UpstreamTimeoutError" }) };
    return { ok: true, status: 200, json: async () => ({ routing: "CLASSIC", quote: {}, permitData: null }) };
  };
  const c1 = createUniswapClient({ apiKey: "k", fetchFn: fetchTimeout, sleep: async () => {} });
  await c1.quote({ tokenIn: WETH, tokenOut: USDC, amount: "1", swapper: SWAPPER, chainId: 11155111 });
  assert.equal(calls, 3);

  let calls2 = 0;
  const fetchNoRoute = async () => {
    calls2++;
    return { ok: false, status: 404, json: async () => ({ errorCode: "NoRouteFoundError" }) };
  };
  const c2 = createUniswapClient({ apiKey: "k", fetchFn: fetchNoRoute, sleep: async () => {} });
  await assert.rejects(
    c2.quote({ tokenIn: WETH, tokenOut: USDC, amount: "1", swapper: SWAPPER, chainId: 11155111 }),
    (e) => e.errorCode === "NoRouteFoundError",
  );
  assert.equal(calls2, 1);
});

test("swap() refuses unpaired signature/permitData", async () => {
  const client = createUniswapClient({ apiKey: "k", fetchFn: async () => ({ ok: true, json: async () => ({}) }) });
  await assert.rejects(client.swap({ quote: {}, permitData }), /signature missing/);
  await assert.rejects(client.swap({ quote: {}, signature: "0xsig" }), /permitData missing/);
});
test("WRAP routing may target the WETH contract itself (live-verified API behavior)", async () => {
  const client = fakeClient({ routing: "WRAP", withPermit: false, swapTo: WETH });
  const chain = fakeChain();
  const res = await executeSwapViaApi({
    client,
    ...chain,
    tokenIn: "0x0000000000000000000000000000000000000000",
    tokenOut: WETH,
    amountIn: 1n,
    now: () => 1000,
  });
  assert.equal(res.routing, "WRAP");
  assert.deepEqual(chain.order.at(-1), ["broadcast", WETH, "0x3593564cdeadbeef"]);
});

test("CLASSIC routing targeting WETH still rejects (allowlist stays routing-scoped)", async () => {
  const client = fakeClient({ routing: "CLASSIC", swapTo: WETH });
  const chain = fakeChain();
  await assert.rejects(
    executeSwapViaApi({ client, ...chain, tokenIn: WETH, tokenOut: USDC, amountIn: 1n, now: () => 1000 }),
    /not in router allowlist/,
  );
});
