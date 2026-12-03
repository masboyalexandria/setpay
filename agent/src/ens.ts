// SetPay Agent — pay-by-name via ENSv2 (Ethereum Sepolia deployment).
//
// ENS track: "Best Integration of AI Agents with ENSv2". A subscriber says
// "pay andi.eth 50 USDC every Friday" and the agent resolves the name to an
// address through the ENSv2 Universal Resolver before any plan is confirmed.
// The confirmation shows name + resolved address; an unresolvable name is an
// explicit rejection, never a guess.
//
// Sepolia ENSv2 deployment (docs.ens.domains/learn/deployments, verified
// on-chain 4 Dec 2026: registrar price/availability calls succeed):
// - ETHRegistrar 0xf633…a3d3 (commit-reveal, paid in MockUSDC on Sepolia)
// - MockUSDC     0x240b…4aa (open mint on testnet)
// - PublicResolverV2 0xdc4a…386f (node-based records, registry-authorized)
// - UniversalResolverV2 0x24e1…2d72
// Legacy ENSv1 resolution remains a fallback path in resolvePayeeName.

import { namehash } from "viem";
import { normalize } from "viem/ens";

export const ENSV2_SEPOLIA = {
  ETH_REGISTRAR: "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3",
  MOCK_USDC: "0x240b0316df57887dbbe58b586508b19e633a14aa",
  PUBLIC_RESOLVER_V2: "0xdc4a563d00f5c3012b699794eb9e13a561be386f",
  UNIVERSAL_RESOLVER_V2: "0x24e1d8e068620b647ca097f961a61055f4f42d72",
} as const;

export class EnsRejection extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnsRejection";
  }
}

/**
 * Resolve an ENS name to an address via the ENSv2 Universal Resolver.
 * Falls back to the chain's default Universal Resolver (legacy namespace)
 * only when ENSv2 returns no address. Throws EnsRejection when neither
 * resolves — the agent never substitutes an address.
 */
export async function resolvePayeeName(
  name: string,
  publicClient: any,
): Promise<{ name: string; address: string; via: "ensv2" | "legacy" }> {
  let normalized: string;
  try {
    normalized = normalize(name);
  } catch {
    throw new EnsRejection(`nama ENS tidak valid: ${name}`);
  }
  const viaV2 = await publicClient.getEnsAddress({
    name: normalized,
    universalResolverAddress: ENSV2_SEPOLIA.UNIVERSAL_RESOLVER_V2,
  });
  if (viaV2) return { name: normalized, address: viaV2, via: "ensv2" };

  const viaLegacy = await publicClient.getEnsAddress({ name: normalized });
  if (viaLegacy) return { name: normalized, address: viaLegacy, via: "legacy" };

  throw new EnsRejection(
    `nama ${normalized} tidak ter-resolve ke alamat mana pun (ENSv2 + legacy) — pembayaran ditolak, agen tidak menebak alamat`,
  );
}

export const ETH_REGISTRAR_ABI = [
  { name: "isAvailable", type: "function", stateMutability: "view", inputs: [{ type: "string" }], outputs: [{ type: "bool" }] },
  {
    name: "getRegisterPrice",
    type: "function",
    stateMutability: "view",
    inputs: [{ type: "string" }, { type: "uint64" }, { type: "address" }],
    outputs: [{ type: "uint256" }, { type: "uint256" }],
  },
  {
    name: "makeCommitment",
    type: "function",
    stateMutability: "pure",
    inputs: [{ type: "string" }, { type: "address" }, { type: "bytes32" }, { type: "address" }, { type: "address" }, { type: "uint64" }, { type: "bytes32" }],
    outputs: [{ type: "bytes32" }],
  },
  { name: "commit", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }], outputs: [] },
  {
    name: "register",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ type: "string" }, { type: "address" }, { type: "bytes32" }, { type: "address" }, { type: "address" }, { type: "uint64" }, { type: "address" }, { type: "bytes32" }],
    outputs: [{ type: "uint256" }],
  },
  { name: "MIN_COMMITMENT_AGE", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
] as const;

export const MOCK_ERC20_ABI = [
  { name: "mint", type: "function", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] },
  { name: "approve", type: "function", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export const PUBLIC_RESOLVER_V2_ABI = [
  { name: "setAddr", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [] },
  { name: "addr", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "address" }] },
] as const;

export interface RegisterNameResult {
  name: string;
  label: string;
  owner: string;
  tokenId: string;
  commitTxHash: string;
  registerTxHash: string;
  setAddrTxHash: string;
  priceMockUsdc: string;
}

/**
 * Register `label`.eth in the Sepolia ENSv2 namespace and point its address
 * record at `payeeAddress`: mint MockUSDC -> approve -> commit -> wait the
 * commitment age -> register -> setAddr. Returns tx evidence for every step.
 */
export async function registerEnsV2Name(args: {
  label: string;
  owner: string;
  payeeAddress: string;
  durationSeconds?: bigint;
  publicClient: any;
  walletClient: any;
  secret: `0x${string}`;
  sleep?: (ms: number) => Promise<void>;
  log?: (event: Record<string, unknown>) => void;
}): Promise<RegisterNameResult> {
  const duration = args.durationSeconds ?? 7_776_000n; // 90 days
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = args.log ?? (() => {});
  const registrar = ENSV2_SEPOLIA.ETH_REGISTRAR;
  const mockUsdc = ENSV2_SEPOLIA.MOCK_USDC;
  const resolver = ENSV2_SEPOLIA.PUBLIC_RESOLVER_V2;
  const zero = "0x0000000000000000000000000000000000000000";
  const zero32 = "0x0000000000000000000000000000000000000000000000000000000000000000";

  const available = await args.publicClient.readContract({
    address: registrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "isAvailable",
    args: [args.label],
  });
  if (!available) throw new EnsRejection(`label ${args.label}.eth tidak tersedia di ENSv2 Sepolia`);

  const [base, premium] = await args.publicClient.readContract({
    address: registrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "getRegisterPrice",
    args: [args.label, duration, mockUsdc],
  });
  const price = base + premium;
  log({ step: "ens-price", label: args.label, priceMockUsdc: price.toString() });

  // Fund the registration with testnet MockUSDC (open mint).
  const balance = await args.publicClient.readContract({
    address: mockUsdc,
    abi: MOCK_ERC20_ABI,
    functionName: "balanceOf",
    args: [args.owner],
  });
  if (balance < price) {
    const mintHash = await args.walletClient.writeContract({
      address: mockUsdc,
      abi: MOCK_ERC20_ABI,
      functionName: "mint",
      args: [args.owner, price - balance],
    });
    await args.publicClient.waitForTransactionReceipt({ hash: mintHash });
    log({ step: "ens-mint", txHash: mintHash });
  }
  const approveHash = await args.walletClient.writeContract({
    address: mockUsdc,
    abi: MOCK_ERC20_ABI,
    functionName: "approve",
    args: [registrar, price],
  });
  await args.publicClient.waitForTransactionReceipt({ hash: approveHash });

  const commitment = await args.publicClient.readContract({
    address: registrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "makeCommitment",
    args: [args.label, args.owner, args.secret, zero, resolver, duration, zero32],
  });
  const commitTxHash = await args.walletClient.writeContract({
    address: registrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "commit",
    args: [commitment],
  });
  await args.publicClient.waitForTransactionReceipt({ hash: commitTxHash });
  log({ step: "ens-commit", txHash: commitTxHash });

  const minAge = await args.publicClient.readContract({
    address: registrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "MIN_COMMITMENT_AGE",
  });
  await sleep(Number(minAge) * 1000 + 5_000);

  const registerTxHash = await args.walletClient.writeContract({
    address: registrar,
    abi: ETH_REGISTRAR_ABI,
    functionName: "register",
    args: [args.label, args.owner, args.secret, zero, resolver, duration, mockUsdc, zero32],
  });
  const registerReceipt = await args.publicClient.waitForTransactionReceipt({ hash: registerTxHash });
  if (registerReceipt.status !== "success") throw new Error(`ENS register tx ${registerTxHash} reverted`);
  log({ step: "ens-register", txHash: registerTxHash });

  const node = namehash(`${args.label}.eth`);
  const setAddrTxHash = await args.walletClient.writeContract({
    address: resolver,
    abi: PUBLIC_RESOLVER_V2_ABI,
    functionName: "setAddr",
    args: [node, args.payeeAddress],
  });
  const setAddrReceipt = await args.publicClient.waitForTransactionReceipt({ hash: setAddrTxHash });
  if (setAddrReceipt.status !== "success") throw new Error(`ENS setAddr tx ${setAddrTxHash} reverted`);
  log({ step: "ens-set-addr", txHash: setAddrTxHash, node });

  return {
    name: `${args.label}.eth`,
    label: args.label,
    owner: args.owner,
    tokenId: node,
    commitTxHash,
    registerTxHash,
    setAddrTxHash,
    priceMockUsdc: price.toString(),
  };
}
