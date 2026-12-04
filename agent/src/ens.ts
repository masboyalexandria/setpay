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
import { normalize, packetToBytes } from "viem/ens";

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
  // Canonical Universal Resolver proxy (same address mainnet/Sepolia,
  // library default) — primary resolution path per the ENSv2 workshop
  // (BUILD-SPEC §14.2.1); verified resolving setpaydemo.eth 5 Dec 2026.
  UNIVERSAL_RESOLVER_PROXY: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
  // ENSV1Resolver mirror: names served by it are legacy-namespace names
  // mirrored into ENSv2 — labelled "legacy-mirror", never "ensv2".
  LEGACY_MIRROR_RESOLVER: "0x322b7581ca210a69c6d0e0d7c88a7688d2789cb0",
} as const;

export const UNIVERSAL_RESOLVER_ABI = [
  {
    name: "findResolver",
    type: "function",
    stateMutability: "view",
    inputs: [{ type: "bytes" }],
    outputs: [{ type: "address" }, { type: "bytes32" }, { type: "uint256" }],
  },
] as const;

export const RESOLVER_DATA_ABI = [
  { name: "data", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "string" }], outputs: [{ type: "bytes" }] },
  { name: "text", type: "function", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "string" }], outputs: [{ type: "string" }] },
] as const;

/** EAC ALL_ROLES mask: bit 0 of every nybble (one unit per role slot). */
export const EAC_ALL_ROLES = BigInt("0x1111111111111111111111111111111111111111111111111111111111111111");

export class EnsRejection extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnsRejection";
  }
}

export type EnsVia = "ensv2" | "legacy-mirror" | "legacy";

/**
 * Resolve an ENS name to an address. Primary path: the canonical
 * Universal Resolver proxy (0xeEeE…EeEe); the `via` label comes from
 * the resolver the UR actually returns — the ENSV1Resolver mirror
 * (0x322b…89cb0) means "legacy-mirror", anything else "ensv2".
 * Fallbacks, in order: UniversalResolverV2 direct, then the chain
 * default resolver ("legacy"). Throws EnsRejection when nothing
 * resolves — the agent never substitutes an address.
 */
export async function resolvePayeeName(
  name: string,
  publicClient: any,
): Promise<{ name: string; address: string; via: EnsVia; resolver?: string }> {
  let normalized: string;
  try {
    normalized = normalize(name);
  } catch {
    throw new EnsRejection(`nama ENS tidak valid: ${name}`);
  }
  const viaProxy = await publicClient.getEnsAddress({
    name: normalized,
    universalResolverAddress: ENSV2_SEPOLIA.UNIVERSAL_RESOLVER_PROXY,
  });
  if (viaProxy) {
    let resolver: string | undefined;
    try {
      const found = await publicClient.readContract({
        address: ENSV2_SEPOLIA.UNIVERSAL_RESOLVER_PROXY,
        abi: UNIVERSAL_RESOLVER_ABI,
        functionName: "findResolver",
        args: [toHex(packetToBytes(normalized))],
      });
      resolver = found[0];
    } catch {
      resolver = undefined; // label stays ensv2; address already proven
    }
    const via: EnsVia =
      resolver?.toLowerCase() === ENSV2_SEPOLIA.LEGACY_MIRROR_RESOLVER.toLowerCase()
        ? "legacy-mirror"
        : "ensv2";
    return { name: normalized, address: viaProxy, via, resolver };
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

// ---------------------------------------------------------------------------
// ENSIP-31 payment-preference (ERC-7930 entries in a data record)
// ---------------------------------------------------------------------------

export interface PaymentPreferenceEntry {
  chainId: number;
  /** Token contract address, or null for the chain's native asset. */
  token: string | null;
  raw: string;
}

/** Encode one ERC-7930 entry: version 0x0001, chainType eip155 (0x0000). */
export function encodeErc7930Entry(chainId: number, token: string | null): string {
  const chainRef = chainId.toString(16).padStart(2, "0");
  const chainRefBytes = chainRef.length % 2 ? "0" + chainRef : chainRef;
  const chainRefLen = (chainRefBytes.length / 2).toString(16).padStart(2, "0");
  const addr = token ? token.toLowerCase().replace(/^0x/, "") : "";
  const addrLen = (addr.length / 2).toString(16).padStart(2, "0");
  return "0x0001" + "0000" + chainRefLen + chainRefBytes + addrLen + addr;
}

/** Parse a payment-preference data-record value (concatenated entries). */
export function parsePaymentPreference(value: string | null | undefined): PaymentPreferenceEntry[] {
  if (!value || value === "0x") return [];
  const hex = value.replace(/^0x/, "").toLowerCase();
  const entries: PaymentPreferenceEntry[] = [];
  let off = 0;
  const byteAt = (i: number) => parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  while (off * 2 < hex.length) {
    const start = off;
    if (hex.slice(off * 2, off * 2 + 4) !== "0001") break; // unknown version: stop, keep what parsed
    off += 2; // version
    off += 2; // chainType (eip155 assumed; others not interpreted)
    const chainRefLen = byteAt(off);
    off += 1;
    const chainRef = hex.slice(off * 2, (off + chainRefLen) * 2);
    off += chainRefLen;
    const addrLen = byteAt(off);
    off += 1;
    const addr = hex.slice(off * 2, (off + addrLen) * 2);
    off += addrLen;
    entries.push({
      chainId: parseInt(chainRef || "0", 16),
      token: addrLen > 0 ? "0x" + addr : null,
      raw: "0x" + hex.slice(start * 2, off * 2),
    });
  }
  return entries;
}

/**
 * Read the payee's ENSIP-31 `payment-preference` data record through
 * the canonical UR (findResolver → resolver.data). Returns [] when the
 * name has no resolver or no record — absence of preference is a
 * normal state, never an error for plan creation.
 */
export async function readPaymentPreference(
  name: string,
  publicClient: any,
): Promise<PaymentPreferenceEntry[]> {
  try {
    const normalized = normalize(name);
    const found = await publicClient.readContract({
      address: ENSV2_SEPOLIA.UNIVERSAL_RESOLVER_PROXY,
      abi: UNIVERSAL_RESOLVER_ABI,
      functionName: "findResolver",
      args: [toHex(packetToBytes(normalized))],
    });
    const resolver = found[0];
    if (!resolver || /^0x0+$/.test(resolver)) return [];
    const value = await publicClient.readContract({
      address: resolver,
      abi: RESOLVER_DATA_ABI,
      functionName: "data",
      args: [namehash(normalized), "payment-preference"],
    });
    return parsePaymentPreference(value);
  } catch {
    return [];
  }
}

/**
 * Human note for plan confirmation. Preference informs; the
 * subscriber's instruction governs — a plan token outside the payee's
 * list produces an explicit warning, never a silent substitution.
 */
export function describePaymentPreference(
  entries: PaymentPreferenceEntry[],
  plan: { chainId: number; token: string | null; tokenSymbol: string },
): string {
  if (entries.length === 0) return "payee tidak memasang preferensi pembayaran ENSIP-31";
  const match = entries.find(
    (e) =>
      e.chainId === plan.chainId &&
      (e.token === null ? plan.token === null : plan.token !== null && e.token.toLowerCase() === plan.token.toLowerCase()),
  );
  if (match) return `payee menerima ${plan.tokenSymbol} di chain ${plan.chainId} (ENSIP-31 payment-preference)`;
  const list = entries
    .map((e) => (e.token ? `token ${e.token} chain ${e.chainId}` : `native chain ${e.chainId}`))
    .join(", ");
  return `PERINGATAN: ${plan.tokenSymbol} chain ${plan.chainId} tidak ada di preferensi ENSIP-31 payee (${list}) — instruksi subscriber tetap yang memerintah, konfirmasi sebelum lanjut`;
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
