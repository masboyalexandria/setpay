// ENSIP-28 owned-account records for agent.setpaydemo.eth (BUILD-SPEC §14.2.8).
// accounts[11155111] listing + EIP-712 Consent proof signed by the listed
// account itself; verified by ecrecover after read-back. Sepolia only.
import { createPublicClient, createWalletClient, http, namehash, encodeAbiParameters, parseAbiParameters, encodeFunctionData, recoverTypedDataAddress, hashTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { readFileSync, writeFileSync } from "node:fs";

const RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const key = readFileSync("/home/hatch/workspace/frantic-and-agents/ethglobal-agent-sepolia-key.txt", "utf8").trim();
const account = privateKeyToAccount(key.startsWith("0x") ? key : "0x" + key);
const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const wallet = createWalletClient({ account, chain: sepolia, transport: http(RPC) });

const RESOLVER = "0xf74eb8dC32c22377b0FC0DF1cf370172Cf828E32";
const AGENT_NAME = "agent.setpaydemo.eth";
const CHAIN_ID = 11155111n;
const node = namehash(AGENT_NAME);
const expiresAt = BigInt(Math.floor(Date.now() / 1000)) + 180n * 24n * 3600n;

const domain = { name: "ENS Name Owned Accounts", version: "1", chainId: 11155111 };
const types = { Consent: [
  { name: "node", type: "bytes32" },
  { name: "accountChainId", type: "uint256" },
  { name: "account", type: "address" },
  { name: "expiresAt", type: "uint256" },
] };
const message = { node, accountChainId: CHAIN_ID, account: account.address, expiresAt };

const signature = await account.signTypedData({ domain, types, primaryType: "Consent", message });
const recovered = await recoverTypedDataAddress({ domain, types, primaryType: "Consent", message, signature });
console.log("digest:", hashTypedData({ domain, types, primaryType: "Consent", message }));
console.log("recovered:", recovered, "expected:", account.address);
if (recovered.toLowerCase() !== account.address.toLowerCase()) throw new Error("local ecrecover mismatch");

const listing = encodeAbiParameters(parseAbiParameters("address"), [account.address]);
const chains = encodeAbiParameters(parseAbiParameters("uint256"), [CHAIN_ID]);
const proof = encodeAbiParameters(parseAbiParameters("uint256, bytes"), [expiresAt, signature]);
const proofKey = `accounts[11155111][${account.address.toLowerCase()}]`;

const ABI = [
  { name: "setData", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "string" }, { type: "bytes" }], outputs: [] },
  { name: "multicall", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes[]" }], outputs: [{ type: "bytes[]" }] },
  { name: "data", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "string" }], outputs: [{ type: "bytes" }] },
];
const evidence = { expiresAt: expiresAt.toString(), proofKey, signature };
async function writeSimulated(label, req) {
  const { request } = await pub.simulateContract({ account: account.address, ...req });
  request.account = account;
  const hash = await wallet.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label} tx ${hash} reverted`);
  console.log(`${label}: ${hash} (gas ${receipt.gasUsed})`);
  evidence[label] = hash;
}

const calls = [
  encodeFunctionData({ abi: ABI, functionName: "setData", args: [node, "accounts[11155111]", listing] }),
  encodeFunctionData({ abi: ABI, functionName: "setData", args: [node, "accounts-chains", chains] }),
  encodeFunctionData({ abi: ABI, functionName: "setData", args: [node, proofKey, proof] }),
];
await writeSimulated("ensip28Multicall", { address: RESOLVER, abi: ABI, functionName: "multicall", args: [calls] });

// Read back + full verification per ENSIP-28 steps
const listingNow = await pub.readContract({ address: RESOLVER, abi: ABI, functionName: "data", args: [node, "accounts[11155111]"] });
const proofNow = await pub.readContract({ address: RESOLVER, abi: ABI, functionName: "data", args: [node, proofKey] });
console.log("listing:", listingNow);
const [exp2, sig2] = await import("viem").then((v) => v.decodeAbiParameters(parseAbiParameters("uint256, bytes"), proofNow));
const rec2 = await recoverTypedDataAddress({ domain, types, primaryType: "Consent", message: { node, accountChainId: CHAIN_ID, account: account.address, expiresAt: exp2 }, signature: sig2 });
const nowSec = BigInt(Math.floor(Date.now() / 1000));
const ok = listingNow.toLowerCase() === listing.toLowerCase() && exp2 === expiresAt && rec2.toLowerCase() === account.address.toLowerCase() && exp2 > nowSec && exp2 <= nowSec + 2n * 365n * 24n * 3600n;
console.log("proof expiresAt:", exp2.toString(), "recovered:", rec2);
console.log(ok ? "ENSIP-28 VERIFIED" : "ENSIP-28 FAIL");
evidence.verified = ok;
writeFileSync("/home/hatch/workspace/ethglobal-agentic-markets/ens-28-evidence.json", JSON.stringify(evidence, null, 2));
if (!ok) process.exit(1);
