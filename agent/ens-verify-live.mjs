// ens-verify-live — read-only verification of every ENS claim the
// README makes (BUILD-SPEC §14.2.13). Run after ens-live.mjs writes.
// Claims that do not pass here must not appear in the README.
import { createPublicClient, http, namehash, toHex, decodeAbiParameters, parseAbiParameters, recoverTypedDataAddress } from "viem";
import { sepolia } from "viem/chains";
import { normalize, packetToBytes } from "viem/ens";
import { readFileSync } from "node:fs";

const RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const UR_PROXY = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
const URV2 = "0x24e1d8e068620b647ca097f961a61055f4f42d72";
const ETH_REGISTRY = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4";
const MIRROR = "0x322b7581ca210a69c6d0e0d7c88a7688d2789cb0";
const AGENT = "0xDa73D520b61D41629ae133F4cf0C1d563eD85123";
const PAYEE = "0x278808062B12017Ed6418AD1D608Ff842031120b";

const UR_ABI = [{ name: "findResolver", type: "function", stateMutability: "view", inputs: [{ type: "bytes" }], outputs: [{ type: "address" }, { type: "bytes32" }, { type: "uint256" }] }];
const REG_ABI = [{ name: "getSubregistry", type: "function", stateMutability: "view", inputs: [{ type: "string" }], outputs: [{ type: "address" }] }];
const RES_ABI = [
  { name: "data", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "string" }], outputs: [{ type: "bytes" }] },
  { name: "text", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "string" }], outputs: [{ type: "string" }] },
];

let pass = 0, fail = 0;
const check = (label, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? " — " + detail : ""}`); ok ? pass++ : fail++; };

async function resolveVia(name, ur) {
  return pub.getEnsAddress({ name: normalize(name), universalResolverAddress: ur });
}

const parentProxy = await resolveVia("setpaydemo.eth", UR_PROXY);
check("setpaydemo.eth resolves via canonical proxy", parentProxy?.toLowerCase() === PAYEE.toLowerCase(), parentProxy);
const parentV2 = await resolveVia("setpaydemo.eth", URV2);
check("setpaydemo.eth resolves via URV2 direct", parentV2?.toLowerCase() === PAYEE.toLowerCase(), parentV2);

const [resolver] = await pub.readContract({ address: UR_PROXY, abi: UR_ABI, functionName: "findResolver", args: [toHex(packetToBytes(normalize("setpaydemo.eth")))] });
check("resolver is ENSv2 (not legacy mirror)", resolver.toLowerCase() !== MIRROR.toLowerCase(), resolver);

const sub = await pub.readContract({ address: ETH_REGISTRY, abi: REG_ABI, functionName: "getSubregistry", args: ["setpaydemo"] });
check("subregistry set for setpaydemo", !/^0x0+$/.test(sub), sub);

const agentAddr = await resolveVia("agent.setpaydemo.eth", UR_PROXY);
check("agent.setpaydemo.eth resolves to agent wallet", agentAddr?.toLowerCase() === AGENT.toLowerCase(), agentAddr);

for (const key of ["alias", "description", "agent-context", "agent-endpoint[web]"]) {
  const v = await pub.getEnsText({ name: normalize("agent.setpaydemo.eth"), key, universalResolverAddress: UR_PROXY });
  check(`agent text record ${key}`, !!v, (v ?? "").slice(0, 80));
}

const pref = await pub.readContract({ address: resolver, abi: RES_ABI, functionName: "data", args: [namehash("setpaydemo.eth"), "payment-preference"] });
check("ENSIP-31 payment-preference present", pref !== "0x" && pref.length > 2, pref);

const reg25key = await pub.getEnsText({ name: normalize("agent.setpaydemo.eth"), key: "agent-context", universalResolverAddress: UR_PROXY }).catch(() => null);

// ENSIP-25 / ERC-8004 two-way loop
const IDENTITY_REGISTRY = "0x8004a818bfb912233c491871b3d84c89a494bd9e";
const REGISTRY_7930 = "0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e";
const IDREG_ABI = [
  { name: "tokenURI", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "string" }] },
  { name: "ownerOf", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
];
let agentId = null;
try {
  agentId = BigInt(JSON.parse(readFileSync("/home/hatch/workspace/ethglobal-agentic-markets/ens-8004-evidence.json", "utf8")).agentId);
} catch {}
if (agentId !== null) {
  const uri = await pub.readContract({ address: IDENTITY_REGISTRY, abi: IDREG_ABI, functionName: "tokenURI", args: [agentId] });
  const file = JSON.parse(Buffer.from(uri.split(",")[1], "base64").toString());
  const ensSvc = file.services?.find((s) => s.name === "ENS");
  check("ERC-8004 registration file names agent.setpaydemo.eth", ensSvc?.endpoint === "agent.setpaydemo.eth", ensSvc?.endpoint);
  const regEntry = file.registrations?.find((r) => r.agentRegistry === `eip155:11155111:${IDENTITY_REGISTRY}`);
  check("ERC-8004 registrations[] points back at registry+agentId", regEntry?.agentId === Number(agentId), JSON.stringify(regEntry));
  const owner = await pub.readContract({ address: IDENTITY_REGISTRY, abi: IDREG_ABI, functionName: "ownerOf", args: [agentId] });
  check("ERC-8004 agent owned by agent wallet", owner.toLowerCase() === AGENT.toLowerCase(), owner);
  const key25 = `agent-registration[${REGISTRY_7930}][${agentId.toString()}]`;
  const v25 = await pub.getEnsText({ name: normalize("agent.setpaydemo.eth"), key: key25, universalResolverAddress: UR_PROXY });
  check("ENSIP-25 agent-registration record = 1", v25 === "1", v25);
} else {
  check("ERC-8004 agentId known", false, "evidence file missing");
}

// EAC narrow grant: hot key wrote setpay:status; out-of-scope writes refused
let hotKey = null;
try {
  hotKey = JSON.parse(readFileSync("/home/hatch/workspace/ethglobal-agentic-markets/ens-eac-evidence.json", "utf8")).hotKey;
} catch {}
const status = await pub.getEnsText({ name: normalize("agent.setpaydemo.eth"), key: "setpay:status", universalResolverAddress: UR_PROXY });
check("hot-key setpay:status record present", !!status, (status ?? "").slice(0, 80));
if (hotKey) {
  const node = namehash("agent.setpaydemo.eth");
  const FULL_ABI = [
    { name: "setAddr", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [] },
    { name: "setText", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "string" }, { type: "string" }], outputs: [] },
    { name: "EACUnauthorizedAccountRoles", type: "error", inputs: [{ type: "uint256" }, { type: "uint256" }, { type: "address" }] },
  ];
  async function refused(req) {
    try { await pub.simulateContract({ account: hotKey, ...req }); return false; }
    catch (e) { return /EACUnauthorizedAccountRoles/.test(JSON.stringify(e, (k, v) => (typeof v === "bigint" ? v.toString() : v))); }
  }
  check("hot key setAddr refused (EAC)", await refused({ address: resolver, abi: FULL_ABI, functionName: "setAddr", args: [node, hotKey] }));
  check("hot key setText(description) refused (EAC)", await refused({ address: resolver, abi: FULL_ABI, functionName: "setText", args: [node, "description", "x"] }));
}

// ENSIP-28 owned-account listing + Consent proof
const node = namehash("agent.setpaydemo.eth");
const listing = await pub.readContract({ address: resolver, abi: RES_ABI, functionName: "data", args: [node, "accounts[11155111]"] });
check("ENSIP-28 accounts[11155111] lists agent wallet", listing.toLowerCase() === ("0x000000000000000000000000" + AGENT.slice(2).toLowerCase()), listing);
const proofKey = `accounts[11155111][${AGENT.toLowerCase()}]`;
const proof = await pub.readContract({ address: resolver, abi: RES_ABI, functionName: "data", args: [node, proofKey] });
try {
  const [exp, sig] = decodeAbiParameters(parseAbiParameters("uint256, bytes"), proof);
  const rec = await recoverTypedDataAddress({
    domain: { name: "ENS Name Owned Accounts", version: "1", chainId: 11155111 },
    types: { Consent: [{ name: "node", type: "bytes32" }, { name: "accountChainId", type: "uint256" }, { name: "account", type: "address" }, { name: "expiresAt", type: "uint256" }] },
    primaryType: "Consent",
    message: { node, accountChainId: 11155111n, account: AGENT, expiresAt: exp },
    signature: sig,
  });
  const now = BigInt(Math.floor(Date.now() / 1000));
  check("ENSIP-28 Consent proof ecrecovers to listed account", rec.toLowerCase() === AGENT.toLowerCase() && exp > now, `expiresAt ${exp}`);
} catch (e) {
  check("ENSIP-28 Consent proof ecrecovers to listed account", false, e.shortMessage ?? e.message.slice(0, 120));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
