// ENSv2 agent namespace live setup (BUILD-SPEC §14.2.3-5).
// Every write is simulated first; a failed simulation aborts that step.
// Testnet (Sepolia) only. Key read from the agent operational key file.
import { createPublicClient, createWalletClient, http, namehash, keccak256, toHex, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { normalize, packetToBytes } from "viem/ens";
import { readFileSync, writeFileSync } from "node:fs";

const RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const key = readFileSync("/home/hatch/workspace/frantic-and-agents/ethglobal-agent-sepolia-key.txt", "utf8").trim();
const account = privateKeyToAccount(key.startsWith("0x") ? key : "0x" + key);
const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const wallet = createWalletClient({ account, chain: sepolia, transport: http(RPC) });

const FACTORY = "0xda70306c98e97ece36f997a21368e53298572991";
// contracts-v2 Sepolia deployment impl (docs impl 0x0822…a126 reverts
// inside deployProxy — same finding as the resolver impl, 4 Dec 2026).
const USER_REGISTRY_IMPL = "0x840fa461059862ea466a711e8c98c8de732061c0";
const ETH_REGISTRY = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4";
const RESOLVER = "0xf74eb8dC32c22377b0FC0DF1cf370172Cf828E32";
const UR_PROXY = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
const ALL_ROLES = BigInt("0x1111111111111111111111111111111111111111111111111111111111111111");
const LABEL = "setpaydemo";
const AGENT_NAME = "agent.setpaydemo.eth";
const PARENT_EXPIRY = 1804018140n; // 2027-03-03 (parent expiry bound)

const FACTORY_ABI = [{ name: "deployProxy", type: "function", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }, { type: "bytes" }], outputs: [{ type: "address" }] }];
const USER_REGISTRY_ABI = [
  { name: "initialize", type: "function", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] },
  { name: "setParent", type: "function", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "string" }], outputs: [] },
  { name: "register", type: "function", stateMutability: "nonpayable", inputs: [{ type: "string" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint64" }], outputs: [{ type: "uint256" }] },
  { name: "getParent", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "address" }, { type: "string" }] },
];
const ETH_REGISTRY_ABI = [
  { name: "setSubregistry", type: "function", stateMutability: "nonpayable", inputs: [{ type: "uint256" }, { type: "address" }], outputs: [] },
  { name: "getSubregistry", type: "function", stateMutability: "view", inputs: [{ type: "string" }], outputs: [{ type: "address" }] },
  { name: "getOwner", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
  { name: "getExpiry", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "uint64" }] },
];
const RESOLVER_ABI = [
  { name: "setAddr", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [] },
  { name: "setText", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "string" }, { type: "string" }], outputs: [] },
  { name: "setData", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "string" }, { type: "bytes" }], outputs: [] },
  { name: "multicall", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes[]" }], outputs: [{ type: "bytes[]" }] },
  { name: "addr", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "address" }] },
  { name: "text", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "string" }], outputs: [{ type: "string" }] },
  { name: "data", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "string" }], outputs: [{ type: "bytes" }] },
];

const evidence = {};
const labelId = (l) => BigInt(keccak256(toHex(l)));

async function writeSimulated(label, req) {
  const { request, result } = await pub.simulateContract({ account: account.address, ...req });
  request.account = account; // local signer (simulate echoes a bare address)
  const hash = await wallet.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label} tx ${hash} reverted`);
  console.log(`${label}: ${hash} (gas ${receipt.gasUsed})`);
  evidence[label] = hash;
  return { hash, result };
}

console.log("agent wallet:", account.address);
console.log("Sepolia ETH:", (await pub.getBalance({ address: account.address })).toString());

// Pre-checks: parent ownership + current subregistry
const parentId = labelId(LABEL);
const owner = await pub.readContract({ address: ETH_REGISTRY, abi: ETH_REGISTRY_ABI, functionName: "getOwner", args: [parentId] });
console.log("setpaydemo owner:", owner);
if (owner.toLowerCase() !== account.address.toLowerCase()) throw new Error("agent wallet does not own setpaydemo.eth");
const expiry = await pub.readContract({ address: ETH_REGISTRY, abi: ETH_REGISTRY_ABI, functionName: "getExpiry", args: [parentId] });
console.log("parent expiry:", expiry.toString());
const currentSub = await pub.readContract({ address: ETH_REGISTRY, abi: ETH_REGISTRY_ABI, functionName: "getSubregistry", args: [LABEL] });
console.log("current subregistry:", currentSub);

// 1. Deploy UserRegistry proxy
const initData = encodeFunctionData({ abi: USER_REGISTRY_ABI, functionName: "initialize", args: [account.address, ALL_ROLES] });
const salt = BigInt(keccak256(toHex("setpay-user-registry-" + account.address.toLowerCase())));
let subregistry;
try {
  const { result } = await writeSimulated("deployUserRegistry", { address: FACTORY, abi: FACTORY_ABI, functionName: "deployProxy", args: [USER_REGISTRY_IMPL, salt, initData] });
  subregistry = result;
} catch (e) {
  console.log("deployProxy failed (may already exist):", e.shortMessage ?? e.message.slice(0, 200));
  subregistry = currentSub;
  if (!subregistry || /^0x0+$/.test(subregistry)) throw e;
}
console.log("subregistry:", subregistry);
evidence.subregistry = subregistry;

// 2. setSubregistry on ETHRegistry
if (currentSub.toLowerCase() !== subregistry.toLowerCase()) {
  await writeSimulated("setSubregistry", { address: ETH_REGISTRY, abi: ETH_REGISTRY_ABI, functionName: "setSubregistry", args: [parentId, subregistry] });
}

// 3. setParent on subregistry
const [par] = await pub.readContract({ address: subregistry, abi: USER_REGISTRY_ABI, functionName: "getParent" }).catch(() => [null]);
if (!par || par.toLowerCase() !== ETH_REGISTRY.toLowerCase()) {
  await writeSimulated("setParent", { address: subregistry, abi: USER_REGISTRY_ABI, functionName: "setParent", args: [ETH_REGISTRY, LABEL] });
}

// 4. register "agent"
const agentExpiry = expiry > 0n ? expiry : PARENT_EXPIRY;
try {
  const { result } = await writeSimulated("registerAgent", { address: subregistry, abi: USER_REGISTRY_ABI, functionName: "register", args: ["agent", account.address, "0x0000000000000000000000000000000000000000", RESOLVER, ALL_ROLES, agentExpiry] });
  evidence.agentTokenId = result.toString();
} catch (e) {
  console.log("register agent failed (may already exist):", e.shortMessage ?? e.message.slice(0, 200));
}

// 5. addr record for agent name → agent wallet
const agentNode = namehash(AGENT_NAME);
const curAddr = await pub.readContract({ address: RESOLVER, abi: RESOLVER_ABI, functionName: "addr", args: [agentNode] });
if (curAddr.toLowerCase() !== account.address.toLowerCase()) {
  await writeSimulated("setAddrAgent", { address: RESOLVER, abi: RESOLVER_ABI, functionName: "setAddr", args: [agentNode, account.address] });
}

// 6. Records: ENSIP-26 on agent name + ENSIP-31 on parent (multicall, fallback sequential)
const parentNode = namehash("setpaydemo.eth");
const context = JSON.stringify({
  agent: "SetPay Agent",
  task: "Autonomous USDC subscription/instalment payments on Ethereum Sepolia: a subscriber approves a ceiling once, the agent pays per instalment inside hard guardrails.",
  chains: ["eip155:11155111"],
  tokens: ["USDC 0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8"],
  interface: "CLI: pay <amount> USDC to <name.eth> every <interval>, <n> times",
  guardrails: "per-instalment cap, per-plan ceiling, daily cap, payee allowlist, kill switch, ENS re-resolution at settlement (changed resolution = refusal)",
  settlement: "Uniswap API CLASSIC swaps (Permit2) on Sepolia; Hedera testnet HSS schedule + HCS decision audit + SPRC receipt token 0.0.11732424",
});
const prefValue = "0x0001000003aa36a71494a9d9ac8a22534e3faca9f4e7f2e2cf85d5e4c80001000003aa36a700";
const calls = [
  encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [agentNode, "alias", "SetPay Agent"] }),
  encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [agentNode, "description", "SetPay Agent: guardrailed autonomous USDC instalment payments, pay-by-ENS-name."] }),
  encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [agentNode, "agent-context", context] }),
  encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [agentNode, "agent-endpoint[web]", "https://github.com/masboyalexandria/setpay"] }),
  encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setData", args: [parentNode, "payment-preference", prefValue] }),
];
try {
  await writeSimulated("recordsMulticall", { address: RESOLVER, abi: RESOLVER_ABI, functionName: "multicall", args: [calls] });
} catch (e) {
  console.log("multicall failed, falling back to sequential writes:", e.shortMessage ?? e.message.slice(0, 160));
  const singles = [
    ["setTextAlias", "setText", [agentNode, "alias", "SetPay Agent"]],
    ["setTextDescription", "setText", [agentNode, "description", "SetPay Agent: guardrailed autonomous USDC instalment payments, pay-by-ENS-name."]],
    ["setTextContext", "setText", [agentNode, "agent-context", context]],
    ["setTextEndpoint", "setText", [agentNode, "agent-endpoint[web]", "https://github.com/masboyalexandria/setpay"]],
    ["setDataPreference", "setData", [parentNode, "payment-preference", prefValue]],
  ];
  for (const [label, fn, args] of singles) {
    await writeSimulated(label, { address: RESOLVER, abi: RESOLVER_ABI, functionName: fn, args });
  }
}

// 7. Read back through the canonical UR
const resolvedAgent = await pub.getEnsAddress({ name: normalize(AGENT_NAME), universalResolverAddress: UR_PROXY });
console.log("UR resolve agent.setpaydemo.eth ->", resolvedAgent);
for (const key of ["alias", "description", "agent-context", "agent-endpoint[web]"]) {
  const v = await pub.getEnsText({ name: normalize(AGENT_NAME), key, universalResolverAddress: UR_PROXY });
  console.log(`text ${key}:`, (v ?? "").slice(0, 120));
}
const pref = await pub.readContract({ address: RESOLVER, abi: RESOLVER_ABI, functionName: "data", args: [parentNode, "payment-preference"] });
console.log("payment-preference:", pref);
const sub = await pub.readContract({ address: ETH_REGISTRY, abi: ETH_REGISTRY_ABI, functionName: "getSubregistry", args: [LABEL] });
console.log("getSubregistry(setpaydemo):", sub);

writeFileSync("/home/hatch/workspace/ethglobal-agentic-markets/ens-namespace-evidence.json", JSON.stringify(evidence, null, 2));
console.log("evidence:", JSON.stringify(evidence));
