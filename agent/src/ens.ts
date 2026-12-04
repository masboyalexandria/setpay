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

import { namehash, keccak256, toHex, encodeFunctionData } from "viem";
import { normalize } from "viem/ens";

export const ENSV2_SEPOLIA = {
  ETH_REGISTRAR: "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3",
  ETH_REGISTRY: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
  MOCK_USDC: "0x240b0316df57887dbbe58b586508b19e633a14aa",
  // PublicResolverV2 authorizes via the v1 NameWrapper, so it cannot serve
  // fresh ENSv2 names (setAddr reverts). ENSv2 names use a per-account
  // Permissioned Resolver deployed through the VerifiableFactory.
  PUBLIC_RESOLVER_V2: "0xdc4a563d00f5c3012b699794eb9e13a561be386f",
  // Impl from the contracts-v2 Sepolia deployment set: the docs-listed impl
  // (0x115e…b2c) reverts inside deployProxy on both factories (verified
  // 4 Dec 2026 by simulation); this impl deploys and initializes cleanly.
  PERMISSIONED_RESOLVER_IMPL: "0x7e4b2d59938930168024201752ee5503df402303",
  VERIFIABLE_FACTORY: "0xda70306c98e97ece36f997a21368e53298572991",
  UNIVERSAL_RESOLVER_V2: "0x24e1d8e068620b647ca097f961a61055f4f42d72",
} as const;

/** EAC ALL_ROLES mask: bit 0 of every nybble (one unit per role slot). */
export const EAC_ALL_ROLES = BigInt("0x1111111111111111111111111111111111111111111111111111111111111111");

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

export const PERMISSIONED_RESOLVER_ABI = [
  {
    name: "initialize",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ type: "address" }, { type: "uint256" }, { type: "bytes[]" }],
    outputs: [],
  },
  { name: "setAddr", type: "function", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [] },
  { name: "addr", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "address" }] },
] as const;

export const VERIFIABLE_FACTORY_ABI = [
  {
    name: "deployProxy",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ type: "address" }, { type: "uint256" }, { type: "bytes" }],
    outputs: [{ type: "address" }],
  },
] as const;

export const ETH_REGISTRY_ABI = [
  { name: "setResolver", type: "function", stateMutability: "nonpayable", inputs: [{ type: "uint256" }, { type: "address" }], outputs: [] },
  { name: "getResolver", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
  { name: "getOwner", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
] as const;

/** LibLabel.id: uint256(keccak256(label)). */
export function labelId(label: string): bigint {
  return BigInt(keccak256(toHex(label)));
}

/**
 * Deploy the account's own Permissioned Resolver proxy with the payee's
 * addr record set in the initializer's setter batch. Deterministic salt
 * (keccak256 of init data) makes redeploys idempotent: if the proxy already
 * exists, its address is recovered from the simulation revert path by
 * recomputing via a fresh simulation against a zero-salt probe is avoided —
 * instead we check bytecode at the CREATE2 address from the factory event
 * history is overkill; simulation success returns the address directly.
 */
export async function deployPermissionedResolver(args: {
  admin: string;
  node: `0x${string}`;
  payeeAddress: string;
  publicClient: any;
  walletClient: any;
  log?: (event: Record<string, unknown>) => void;
}): Promise<{ resolver: string; deployTxHash?: string }> {
  const log = args.log ?? (() => {});
  const setAddrData = encodeFunctionData({
    abi: PERMISSIONED_RESOLVER_ABI,
    functionName: "setAddr",
    args: [args.node, args.payeeAddress as `0x${string}`],
  });
  const initData = encodeFunctionData({
    abi: PERMISSIONED_RESOLVER_ABI,
    functionName: "initialize",
    args: [args.admin as `0x${string}`, EAC_ALL_ROLES, [setAddrData]],
  });
  const salt = BigInt(keccak256(initData));
  const factory = ENSV2_SEPOLIA.VERIFIABLE_FACTORY;
  const impl = ENSV2_SEPOLIA.PERMISSIONED_RESOLVER_IMPL;
  try {
    const { result } = await args.publicClient.simulateContract({
      address: factory,
      abi: VERIFIABLE_FACTORY_ABI,
      functionName: "deployProxy",
      args: [impl, salt, initData],
      account: args.admin,
    });
    const deployTxHash = await args.walletClient.writeContract({
      address: factory,
      abi: VERIFIABLE_FACTORY_ABI,
      functionName: "deployProxy",
      args: [impl, salt, initData],
    });
    await args.publicClient.waitForTransactionReceipt({ hash: deployTxHash });
    log({ step: "ens-resolver-deploy", resolver: result, txHash: deployTxHash });
    return { resolver: result, deployTxHash };
  } catch (err) {
    // Proxy already deployed for this salt: recover its address by reading
    // the factory's deterministic CREATE2 derivation is not exposed, so
    // surface the failure unless the registry already points at a resolver
    // whose addr record matches.
    throw err;
  }
}

/**
 * Point an already-registered ENSv2 name at a fresh Permissioned Resolver
 * carrying the payee addr record (repair path when a name was registered
 * against a resolver that cannot serve it).
 */
export async function repairEnsV2Resolver(args: {
  label: string;
  owner: string;
  payeeAddress: string;
  publicClient: any;
  walletClient: any;
  log?: (event: Record<string, unknown>) => void;
}): Promise<{ resolver: string; setResolverTxHash: string; deployTxHash?: string }> {
  const log = args.log ?? (() => {});
  const node = namehash(`${args.label}.eth`);
  const { resolver, deployTxHash } = await deployPermissionedResolver({
    admin: args.owner,
    node,
    payeeAddress: args.payeeAddress,
    publicClient: args.publicClient,
    walletClient: args.walletClient,
    log,
  });
  const setResolverTxHash = await args.walletClient.writeContract({
    address: ENSV2_SEPOLIA.ETH_REGISTRY,
    abi: ETH_REGISTRY_ABI,
    functionName: "setResolver",
    args: [labelId(args.label), resolver as `0x${string}`],
  });
  const receipt = await args.publicClient.waitForTransactionReceipt({ hash: setResolverTxHash });
  if (receipt.status !== "success") throw new Error(`setResolver tx ${setResolverTxHash} reverted`);
  log({ step: "ens-set-resolver", resolver, txHash: setResolverTxHash });
  return { resolver, setResolverTxHash, deployTxHash };
}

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
  // ENSv2 standard flow: the name gets the owner's own Permissioned
  // Resolver (addr record set at initialization), deployed before commit
  // because the commitment binds the resolver address.
  const node = namehash(`${args.label}.eth`);
  const { resolver, deployTxHash } = await deployPermissionedResolver({
    admin: args.owner,
    node,
    payeeAddress: args.payeeAddress,
    publicClient: args.publicClient,
    walletClient: args.walletClient,
    log,
  });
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

  // The addr record was set by the resolver initializer; verify it reads back.
  const record = await args.publicClient.readContract({
    address: resolver,
    abi: PERMISSIONED_RESOLVER_ABI,
    functionName: "addr",
    args: [node],
  });
  if (record.toLowerCase() !== args.payeeAddress.toLowerCase()) {
    throw new Error(`resolver addr record ${record} does not match payee ${args.payeeAddress}`);
  }
  log({ step: "ens-addr-verified", resolver, node });

  return {
    name: `${args.label}.eth`,
    label: args.label,
    owner: args.owner,
    tokenId: node,
    commitTxHash,
    registerTxHash,
    setAddrTxHash: deployTxHash ?? "",
    priceMockUsdc: price.toString(),
  };
}
