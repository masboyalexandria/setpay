// SetPay Agent — deterministic natural-language intent parser (EN + ID).
//
// Design rules (BUILD-SPEC §2.1):
// - Rule-based only: no LLM, no external API key. Fully unit-testable.
// - The parser NEVER guesses: ambiguous input produces an explicit
//   ParseRejection with a human-readable reason.
// - Output is a structured plan intent plus a confirmation summary that the
//   CLI shows before any plan is created. The parser never touches keys.

import { parseUnits } from "viem";
import { normalize } from "viem/ens";

export interface ParsedIntent {
  /** 0x address when the payee was given as an address or found in the registry. */
  payee: string | null;
  /** ENS-style name (e.g. "andi.eth") when the payee was given as a name. */
  payeeName: string | null;
  /** Amount in the token's smallest unit. */
  amountWei: bigint;
  /** Human amount as written, normalized to a dot-decimal string. */
  amountHuman: string;
  tokenSymbol: string;
  /** Seconds between instalments; 0 means a one-time payment. */
  intervalSeconds: number;
  /** Number of instalments. */
  payments: number;
  /** Human-readable confirmation summary (shown before plan creation). */
  summary: string;
}

export class ParseRejection extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ParseRejection";
  }
}

/** Tokens the agent knows how to denominate a plan in. */
export const KNOWN_TOKENS: Record<string, number> = {
  USDC: 6,
  WETH: 18,
  ETH: 18,
  DAI: 18,
  UNI: 18,
};

const WEEKDAYS_EN = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];
const WEEKDAYS_ID = [
  "senin",
  "selasa",
  "rabu",
  "kamis",
  "jumat",
  "sabtu",
  "minggu",
];

function reject(reason: string): never {
  throw new ParseRejection(reason);
}

/** Normalize an amount string: "0,05" (ID decimal comma) -> "0.05"; "1,000" -> "1000". */
function normalizeAmount(raw: string): string {
  if (/^\d{1,3}(,\d{3})+$/.test(raw)) return raw.replace(/,/g, ""); // thousands separators
  return raw.replace(",", ".");
}

function parseAmountAndToken(text: string): { amountHuman: string; tokenSymbol: string } {
  // Amount followed by a token-like word (2-10 uppercase letters).
  const matches = [...text.matchAll(/(\d+(?:[.,]\d+)?)\s*([A-Za-z]{2,10})\b/g)].filter((m) =>
    /^[A-Z]{2,10}$/.test(m[2].toUpperCase()) && /[A-Za-z]/.test(m[2]),
  );
  // Keep only matches whose word is fully uppercase in the original text or a known token.
  const tokenMatches = matches.filter(
    (m) => m[2] === m[2].toUpperCase() || KNOWN_TOKENS[m[2].toUpperCase()] !== undefined,
  );
  if (tokenMatches.length === 0) {
    reject("jumlah dan token tidak ditemukan (contoh: \"0.05 USDC\")");
  }
  if (tokenMatches.length > 1) {
    reject(`lebih dari satu jumlah/token ditemukan (${tokenMatches.map((m) => m[0]).join(", ")}) — ambigu`);
  }
  const [, rawAmount, rawToken] = tokenMatches[0];
  const tokenSymbol = rawToken.toUpperCase();
  if (KNOWN_TOKENS[tokenSymbol] === undefined) {
    reject(`token tidak dikenal: ${tokenSymbol} (dikenal: ${Object.keys(KNOWN_TOKENS).join(", ")})`);
  }
  const amountHuman = normalizeAmount(rawAmount);
  if (!(Number(amountHuman) > 0)) reject(`jumlah harus lebih dari nol: ${rawAmount}`);
  return { amountHuman, tokenSymbol };
}

function parsePayee(
  text: string,
  registry: Record<string, string>,
): { payee: string | null; payeeName: string | null } {
  const lower = text.toLowerCase();

  // Malformed 0x strings must be rejected, never truncated or guessed.
  const hexLike = [...text.matchAll(/0x[0-9a-fA-F]+/g)].map((m) => m[0]);
  for (const h of hexLike) {
    if (h.length !== 42) reject(`alamat tidak valid: ${h} (harus 0x + 40 karakter hex)`);
  }
  const addresses = [...new Set(hexLike.map((h) => h.toLowerCase()))];
  // ENS names: multi-label dotted names (subnames like
  // agent.setpaydemo.eth, DNS names like budi.xyz). The final label
  // must be alphabetic with ≥2 chars so decimals ("5.5") and version
  // strings never parse as names. ENSIP-15 normalization decides
  // validity; an invalid candidate is an explicit rejection.
  const rawNames = [...lower.matchAll(/\b([a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+)\b/g)].map((m) => m[1]);
  const names: string[] = [];
  for (const raw of new Set(rawNames)) {
    const labels = raw.split(".");
    const tld = labels[labels.length - 1];
    if (!/^[a-z]{2,}$/.test(tld)) continue;
    if (labels.some((l) => l.startsWith("-") || l.endsWith("-"))) continue;
    try {
      names.push(normalize(raw));
    } catch {
      reject(`nama tidak valid menurut ENSIP-15: ${raw}`);
    }
  }

  const registryHits = Object.keys(registry).filter((name) =>
    new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text),
  );

  const candidates: { payee: string | null; payeeName: string | null }[] = [];
  for (const a of addresses) candidates.push({ payee: a, payeeName: null });
  for (const n of names) candidates.push({ payee: null, payeeName: n });
  for (const r of registryHits) candidates.push({ payee: registry[r], payeeName: r });

  if (candidates.length === 0) {
    reject("penerima tidak ditemukan (beri alamat 0x…, nama .eth, atau nama terdaftar)");
  }
  if (candidates.length > 1) {
    reject("lebih dari satu penerima ditemukan — ambigu");
  }
  return candidates[0];
}

function parseInterval(text: string): { intervalSeconds: number; oneTime: boolean } {
  const t = ` ${text.toLowerCase()} `;

  if (/\b(once|one time|sekali|satu kali)\b/.test(t)) {
    return { intervalSeconds: 0, oneTime: true };
  }

  const everyN = t.match(/\b(?:every|setiap|tiap|per)\s+(\d+)\s*(hours?|jam|days?|hari|weeks?|minggu|months?|bulan)\b/);
  if (everyN) {
    const n = Number(everyN[1]);
    if (!(n > 0)) reject(`interval harus lebih dari nol: ${everyN[0].trim()}`);
    const unit = everyN[2];
    const mult = /hour|jam/.test(unit) ? 3600 : /day|hari/.test(unit) ? 86400 : /week|minggu/.test(unit) ? 604800 : 2592000;
    return { intervalSeconds: n * mult, oneTime: false };
  }

  if (/\b(hourly|every hour|setiap jam|tiap jam)\b/.test(t)) return { intervalSeconds: 3600, oneTime: false };
  if (/\b(daily|every day|setiap hari|tiap hari)\b/.test(t)) return { intervalSeconds: 86400, oneTime: false };

  const weekday = new RegExp(
    `\\b(?:every|setiap|tiap)\\s+(${[...WEEKDAYS_EN, ...WEEKDAYS_ID].join("|")})\\b`,
  );
  if (weekday.test(t)) return { intervalSeconds: 604800, oneTime: false };

  if (/\b(weekly|every week|setiap minggu|tiap minggu)\b/.test(t)) return { intervalSeconds: 604800, oneTime: false };
  if (/\b(monthly|every month|setiap bulan|tiap bulan)\b/.test(t)) return { intervalSeconds: 2592000, oneTime: false };

  reject("interval tidak ditemukan (contoh: \"every day\", \"tiap Jumat\", \"setiap 2 jam\", \"once\")");
}

function parsePayments(text: string, oneTime: boolean): number {
  const t = text.toLowerCase();
  const matches = [
    ...t.matchAll(/\b(\d+)\s*(?:times|kali)\b/g),
    ...t.matchAll(/\b(\d+)\s*x\b/g),
  ].map((m) => Number(m[1]));
  const distinct = [...new Set(matches)];

  if (oneTime) {
    if (distinct.some((n) => n !== 1)) {
      reject("pembayaran sekali (\"once/sekali\") bertentangan dengan jumlah pembayaran lebih dari 1");
    }
    return 1;
  }
  if (distinct.length === 0) {
    reject("jumlah pembayaran tidak disebutkan (contoh: \"5 times\", \"3x\", \"4 kali\")");
  }
  if (distinct.length > 1) {
    reject(`jumlah pembayaran ambigu: ${distinct.join(" vs ")}`);
  }
  if (!(distinct[0] > 0)) reject("jumlah pembayaran harus lebih dari nol");
  return distinct[0];
}

function describeInterval(intervalSeconds: number): string {
  if (intervalSeconds === 0) return "once";
  if (intervalSeconds === 3600) return "every hour";
  if (intervalSeconds === 86400) return "every day";
  if (intervalSeconds === 604800) return "every week";
  if (intervalSeconds === 2592000) return "every month (30 days)";
  if (intervalSeconds % 86400 === 0) return `every ${intervalSeconds / 86400} days`;
  if (intervalSeconds % 3600 === 0) return `every ${intervalSeconds / 3600} hours`;
  return `every ${intervalSeconds} seconds`;
}

/**
 * Parse a natural-language recurring-payment request (English or Indonesian).
 * Throws ParseRejection with an explicit reason on any ambiguity.
 */
export function parseIntent(
  text: string,
  opts: { registry?: Record<string, string> } = {},
): ParsedIntent {
  if (!text || !text.trim()) reject("kalimat kosong");
  const registry = opts.registry ?? {};

  const { amountHuman, tokenSymbol } = parseAmountAndToken(text);
  const { payee, payeeName } = parsePayee(text, registry);
  const { intervalSeconds, oneTime } = parseInterval(text);
  const payments = parsePayments(text, oneTime);

  const amountWei = parseUnits(amountHuman, KNOWN_TOKENS[tokenSymbol]);
  const who = payeeName ?? payee;
  const summary =
    intervalSeconds === 0
      ? `Pay ${amountHuman} ${tokenSymbol} to ${who} once.`
      : `Pay ${amountHuman} ${tokenSymbol} to ${who} ${describeInterval(intervalSeconds)}, ${payments} payments.`;

  return { payee, payeeName, amountWei, amountHuman, tokenSymbol, intervalSeconds, payments, summary };
}
