// ens-verify-live — read-only verification of every ENS claim the
// README makes (BUILD-SPEC §14.2.13). Run after ens-live.mjs writes.
// Claims that do not pass here must not appear in the README.
import { createPublicClient, http, namehash, toHex } from "viem";
import { sepolia } from "viem/chains";
import { normalize, packetToBytes } from "viem/ens";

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
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
