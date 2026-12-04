// ERC-8004 registration + ENSIP-25 loop for SetPay Agent (BUILD-SPEC §14.2.6).
// register(agentURI) -> agentId from Registered event -> setAgentURI with
// registrations[] filled -> ENS text record agent-registration[<registry>][<id>]="1".
// Every write simulated first. Sepolia only.
import { createPublicClient, createWalletClient, http, namehash, decodeEventLog, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import { readFileSync, writeFileSync } from "node:fs";

const RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const key = readFileSync("/home/hatch/workspace/frantic-and-agents/ethglobal-agent-sepolia-key.txt", "utf8").trim();
const account = privateKeyToAccount(key.startsWith("0x") ? key : "0x" + key);
const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const wallet = createWalletClient({ account, chain: sepolia, transport: http(RPC) });

const IDENTITY_REGISTRY = "0x8004a818bfb912233c491871b3d84c89a494bd9e";
const RESOLVER = "0xf74eb8dC32c22377b0FC0DF1cf370172Cf828E32";
const UR_PROXY = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
const AGENT_NAME = "agent.setpaydemo.eth";
// ERC-7930 encoding of the Sepolia IdentityRegistry (ENSIP-25 registry key part)
const REGISTRY_7930 = "0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e";

const REG_ABI = [
  { name: "register", type: "function", stateMutability: "nonpayable", inputs: [{ type: "string" }], outputs: [{ type: "uint256" }] },
  { name: "setAgentURI", type: "function", stateMutability: "nonpayable", inputs: [{ type: "uint256" }, { type: "string" }], outputs: [] },
  { name: "tokenURI", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "string" }] },
  { name: "ownerOf", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
  { name: "Registered", type: "event", inputs: [{ name: "agentId", type: "uint256", indexed: true }, { name: "agentURI", type: "string" }, { name: "owner", type: "address", indexed: true }] },
];
const RESOLVER_ABI = [
  { name: "setText", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "string" }, { type: "string" }], outputs: [] },
  { name: "text", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "string" }], outputs: [{ type: "string" }] },
];

const evidence = {};
async function writeSimulated(label, req) {
  const { request, result } = await pub.simulateContract({ account: account.address, ...req });
  request.account = account;
  const hash = await wallet.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label} tx ${hash} reverted`);
  console.log(`${label}: ${hash} (gas ${receipt.gasUsed})`);
  evidence[label] = hash;
  return { hash, result, receipt };
}

function registrationFile(agentId) {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "SetPay Agent",
    description: "Guardrailed autonomous USDC instalment payments on Ethereum Sepolia: subscriber approves a ceiling once, the agent pays per instalment inside hard guardrails (per-instalment cap, plan ceiling, daily cap, payee allowlist, kill switch, ENS re-resolution at settlement). Settlement via Uniswap API CLASSIC swaps (Permit2); Hedera testnet HSS schedule + HCS decision audit + SPRC receipt token 0.0.11732424.",
    services: [
      { name: "ENS", endpoint: AGENT_NAME },
      { name: "web", endpoint: "https://github.com/masboyalexandria/setpay" },
    ],
    x402Support: false,
    active: true,
    registrations: agentId === null ? [] : [{ agentId: Number(agentId), agentRegistry: `eip155:11155111:${IDENTITY_REGISTRY}` }],
  };
}
const toDataUri = (obj) => "data:application/json;base64," + Buffer.from(JSON.stringify(obj)).toString("base64");

// Idempotency: if evidence file already has an agentId, reuse it.
let agentId = null;
try {
  const prev = JSON.parse(readFileSync("/home/hatch/workspace/ethglobal-agentic-markets/ens-8004-evidence.json", "utf8"));
  if (prev.agentId) agentId = BigInt(prev.agentId);
} catch {}

if (agentId === null) {
  const { receipt } = await writeSimulated("register8004", { address: IDENTITY_REGISTRY, abi: REG_ABI, functionName: "register", args: [toDataUri(registrationFile(null))] });
  for (const log of receipt.logs) {
    try {
      const ev = decodeEventLog({ abi: REG_ABI, data: log.data, topics: log.topics });
      if (ev.eventName === "Registered") agentId = ev.args.agentId;
    } catch {}
  }
  if (agentId === null) throw new Error("Registered event not found");
}
console.log("agentId:", agentId.toString());
evidence.agentId = agentId.toString();
// Persist immediately so a later read failure never re-registers.
writeFileSync("/home/hatch/workspace/ethglobal-agentic-markets/ens-8004-evidence.json", JSON.stringify(evidence, null, 2));

async function readWithRetry(label, fn) {
  let last;
  for (let i = 0; i < 6; i++) {
    try { return await fn(); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 4000)); }
  }
  throw last;
}

// setAgentURI with registrations[] filled (skip if already set)
const finalUri = toDataUri(registrationFile(agentId));
const currentUri = await readWithRetry("tokenURI", () => pub.readContract({ address: IDENTITY_REGISTRY, abi: REG_ABI, functionName: "tokenURI", args: [agentId] }));
if (currentUri !== finalUri) {
  await writeSimulated("setAgentURI", { address: IDENTITY_REGISTRY, abi: REG_ABI, functionName: "setAgentURI", args: [agentId, finalUri] });
}
evidence.agentURI = finalUri;

// ENSIP-25 text record on the agent name
const node = namehash(AGENT_NAME);
const recordKey = `agent-registration[${REGISTRY_7930}][${agentId.toString()}]`;
const cur = await pub.readContract({ address: RESOLVER, abi: RESOLVER_ABI, functionName: "text", args: [node, recordKey] });
if (cur !== "1") {
  await writeSimulated("setEnsip25", { address: RESOLVER, abi: RESOLVER_ABI, functionName: "setText", args: [node, recordKey, "1"] });
}
evidence.ensip25Key = recordKey;

// Two-way verification (ENSIP-25 loop)
const uriNow = await readWithRetry("tokenURI", () => pub.readContract({ address: IDENTITY_REGISTRY, abi: REG_ABI, functionName: "tokenURI", args: [agentId] }));
const file = JSON.parse(Buffer.from(uriNow.split(",")[1], "base64").toString());
const ensService = file.services.find((s) => s.name === "ENS");
const recordNow = await pub.getEnsText({ name: normalize(AGENT_NAME), key: recordKey, universalResolverAddress: UR_PROXY });
const owner = await pub.readContract({ address: IDENTITY_REGISTRY, abi: REG_ABI, functionName: "ownerOf", args: [agentId] });
const verified = ensService?.endpoint === AGENT_NAME && recordNow === "1" && owner.toLowerCase() === account.address.toLowerCase();
console.log("registration file ENS service:", ensService?.endpoint);
console.log("ENSIP-25 record via UR:", recordNow);
console.log("registry owner:", owner);
console.log(verified ? "ENSIP-25 VERIFIED" : "ENSIP-25 CLAIMED-ONLY");
evidence.verified = verified;

writeFileSync("/home/hatch/workspace/ethglobal-agentic-markets/ens-8004-evidence.json", JSON.stringify(evidence, null, 2));
console.log("evidence:", JSON.stringify({ ...evidence, agentURI: evidence.agentURI.slice(0, 60) + "…" }));
if (!verified) process.exit(1);
