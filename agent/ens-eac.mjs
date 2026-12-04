// EAC narrow-grant proof (BUILD-SPEC §14.2.7): a hot key may write ONLY
// the `setpay:status` text record on agent.setpaydemo.eth. In-scope write
// is a real tx; out-of-scope writes are simulated and must revert with
// EACUnauthorizedAccountRoles. Sepolia only; every write simulated first.
import { createPublicClient, createWalletClient, http, namehash, toHex, parseEther } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { sepolia } from "viem/chains";
import { normalize, packetToBytes } from "viem/ens";
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";

const RPC = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const AGENT_KEY_FILE = "/home/hatch/workspace/frantic-and-agents/ethglobal-agent-sepolia-key.txt";
const HOT_KEY_FILE = "/home/hatch/workspace/frantic-and-agents/ethglobal-hotkey-sepolia-key.txt";
const agentKey = readFileSync(AGENT_KEY_FILE, "utf8").trim();
const agent = privateKeyToAccount(agentKey.startsWith("0x") ? agentKey : "0x" + agentKey);
if (!existsSync(HOT_KEY_FILE)) {
  writeFileSync(HOT_KEY_FILE, generatePrivateKey(), { mode: 0o600 });
  chmodSync(HOT_KEY_FILE, 0o600);
}
const hotKey = readFileSync(HOT_KEY_FILE, "utf8").trim();
const hot = privateKeyToAccount(hotKey.startsWith("0x") ? hotKey : "0x" + hotKey);

const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const agentWallet = createWalletClient({ account: agent, chain: sepolia, transport: http(RPC) });
const hotWallet = createWalletClient({ account: hot, chain: sepolia, transport: http(RPC) });

const RESOLVER = "0xf74eb8dC32c22377b0FC0DF1cf370172Cf828E32";
const UR_PROXY = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
const AGENT_NAME = "agent.setpaydemo.eth";
const STATUS_KEY = "setpay:status";
const ROLE_SET_TEXT = 1n << 4n;
const ROLE_SET_ADDR = 1n << 0n;

const ABI = [
  { name: "authorizeTextRoles", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes" }, { type: "string" }, { type: "address" }, { type: "bool" }], outputs: [{ type: "bool" }] },
  { name: "setText", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "string" }, { type: "string" }], outputs: [] },
  { name: "setAddr", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [] },
  { name: "text", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "string" }], outputs: [{ type: "string" }] },
  { name: "hasRoles", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }, { type: "uint256" }, { type: "address" }], outputs: [{ type: "bool" }] },
  { name: "EACUnauthorizedAccountRoles", type: "error", inputs: [{ type: "uint256" }, { type: "uint256" }, { type: "address" }] },
];

const evidence = { hotKey: hot.address, resolver: RESOLVER, name: AGENT_NAME, scopedKey: STATUS_KEY };
const node = namehash(AGENT_NAME);
const dnsName = toHex(packetToBytes(normalize(AGENT_NAME)));

async function writeSimulated(label, wallet, from, req) {
  const { request, result } = await pub.simulateContract({ account: from, ...req });
  request.account = wallet.account;
  const hash = await wallet.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label} tx ${hash} reverted`);
  console.log(`${label}: ${hash} (gas ${receipt.gasUsed})`);
  evidence[label] = hash;
  return { hash, result };
}

console.log("agent:", agent.address, "hot:", hot.address);

// 1. Fund hot key with dust (0.002 ETH) if needed
const hotBal = await pub.getBalance({ address: hot.address });
if (hotBal < parseEther("0.001")) {
  const hash = await agentWallet.sendTransaction({ to: hot.address, value: parseEther("0.002") });
  await pub.waitForTransactionReceipt({ hash });
  console.log("fundHotKey:", hash);
  evidence.fundHotKey = hash;
}

// 2. Grant ROLE_SET_TEXT scoped to (agent.setpaydemo.eth, "setpay:status")
await writeSimulated("grantTextRoles", agentWallet, agent.address, {
  address: RESOLVER, abi: ABI, functionName: "authorizeTextRoles",
  args: [dnsName, STATUS_KEY, hot.address, true],
});

// 3. In-scope write by hot key (real tx)
const statusValue = "active: guardrailed instalment agent (Sepolia testnet demo)";
await writeSimulated("hotSetStatus", hotWallet, hot.address, {
  address: RESOLVER, abi: ABI, functionName: "setText", args: [node, STATUS_KEY, statusValue],
});

// 4. Out-of-scope writes must revert in simulation
async function expectRefused(label, req) {
  try {
    await pub.simulateContract({ account: hot.address, ...req });
    console.log(`${label}: NOT REFUSED (unexpected)`);
    evidence[label] = "not-refused";
    return false;
  } catch (e) {
    const msg = e.shortMessage ?? e.message;
    const isEac = /EACUnauthorizedAccountRoles/.test(JSON.stringify(e, (k, v) => (typeof v === "bigint" ? v.toString() : v)) + msg);
    console.log(`${label}: refused${isEac ? " (EACUnauthorizedAccountRoles)" : ""} — ${msg.slice(0, 160)}`);
    evidence[label] = isEac ? "refused:EACUnauthorizedAccountRoles" : "refused:other";
    return isEac;
  }
}
const refusedAddr = await expectRefused("hotSetAddrRefused", {
  address: RESOLVER, abi: ABI, functionName: "setAddr", args: [node, hot.address],
});
const refusedOtherKey = await expectRefused("hotSetOtherKeyRefused", {
  address: RESOLVER, abi: ABI, functionName: "setText", args: [node, "description", "hijacked by hot key"],
});

// 5. Read back via UR + role sanity
const viaUr = await pub.getEnsText({ name: normalize(AGENT_NAME), key: STATUS_KEY, universalResolverAddress: UR_PROXY });
console.log("UR text setpay:status:", viaUr);
evidence.statusReadBack = viaUr;
const ok = viaUr === statusValue && refusedAddr && refusedOtherKey;
console.log(ok ? "EAC NARROW-GRANT PROOF: PASS" : "EAC NARROW-GRANT PROOF: FAIL");
evidence.pass = ok;
writeFileSync("/home/hatch/workspace/ethglobal-agentic-markets/ens-eac-evidence.json", JSON.stringify(evidence, null, 2));
if (!ok) process.exit(1);
