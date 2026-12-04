// ENS unit tests (BUILD-SPEC §14.2.13): resolution via-labels through
// the canonical UR proxy, ERC-7930 payment-preference encode/parse,
// and the confirmation note. Injected fake clients — no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolvePayeeName,
  encodeErc7930Entry,
  parsePaymentPreference,
  readPaymentPreference,
  describePaymentPreference,
  EnsRejection,
  ENSV2_SEPOLIA,
} from "../dist/ens.js";

const ADDR = "0x278808062B12017Ed6418AD1D608Ff842031120b";
const USDC = "0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8";

function fakeClient({ proxyAddr = ADDR, resolver = "0xf74eb8dC32c22377b0FC0DF1cf370172Cf828E32", dataValue = "0x" } = {}) {
  const calls = [];
  return {
    calls,
    async getEnsAddress({ name, universalResolverAddress }) {
      calls.push(["getEnsAddress", name, universalResolverAddress ?? "default"]);
      if (universalResolverAddress === ENSV2_SEPOLIA.UNIVERSAL_RESOLVER_PROXY) return proxyAddr;
      return null;
    },
    async readContract({ address, functionName, args }) {
      calls.push(["readContract", address, functionName]);
      if (functionName === "findResolver") return [resolver, "0x" + "00".repeat(32), 0n];
      if (functionName === "data") return dataValue;
      throw new Error("unexpected " + functionName);
    },
  };
}

test("resolution: canonical proxy primary, ensv2 label + resolver evidence", async () => {
  const client = fakeClient();
  const r = await resolvePayeeName("setpaydemo.eth", client);
  assert.equal(r.address, ADDR);
  assert.equal(r.via, "ensv2");
  assert.equal(r.resolver, "0xf74eb8dC32c22377b0FC0DF1cf370172Cf828E32");
  assert.equal(client.calls[0][2], ENSV2_SEPOLIA.UNIVERSAL_RESOLVER_PROXY);
});

test("resolution: mirror resolver is labelled legacy-mirror, never ensv2", async () => {
  const client = fakeClient({ resolver: ENSV2_SEPOLIA.LEGACY_MIRROR_RESOLVER });
  const r = await resolvePayeeName("oldname.eth", client);
  assert.equal(r.via, "legacy-mirror");
});

test("resolution: subname resolves whole (no truncation)", async () => {
  const client = fakeClient();
  const r = await resolvePayeeName("agent.setpaydemo.eth", client);
  assert.equal(r.name, "agent.setpaydemo.eth");
  assert.equal(r.address, ADDR);
});

test("resolution: unresolvable name rejects explicitly", async () => {
  const client = fakeClient({ proxyAddr: null });
  await assert.rejects(resolvePayeeName("nobody.eth", client), EnsRejection);
});

test("ERC-7930: encode matches the workshop-verified Sepolia entries", () => {
  assert.equal(
    encodeErc7930Entry(11155111, USDC),
    "0x0001000003aa36a71494a9d9ac8a22534e3faca9f4e7f2e2cf85d5e4c8",
  );
  assert.equal(encodeErc7930Entry(11155111, null), "0x0001000003aa36a700");
});

test("ERC-7930: parse round-trips concatenated entries, empty = no preference", () => {
  const value = encodeErc7930Entry(11155111, USDC) + encodeErc7930Entry(11155111, null).slice(2);
  const entries = parsePaymentPreference(value);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].chainId, 11155111);
  assert.equal(entries[0].token, USDC.toLowerCase());
  assert.equal(entries[1].token, null);
  assert.deepEqual(parsePaymentPreference("0x"), []);
  assert.deepEqual(parsePaymentPreference(null), []);
});

test("payment-preference: read via UR findResolver → resolver.data", async () => {
  const value = encodeErc7930Entry(11155111, USDC);
  const client = fakeClient({ dataValue: value });
  const entries = await readPaymentPreference("setpaydemo.eth", client);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].token, USDC.toLowerCase());
});

test("payment-preference note: match confirms, mismatch warns, absent is neutral", () => {
  const entries = parsePaymentPreference(encodeErc7930Entry(11155111, USDC));
  assert.match(
    describePaymentPreference(entries, { chainId: 11155111, token: USDC, tokenSymbol: "USDC" }),
    /menerima USDC/,
  );
  assert.match(
    describePaymentPreference(entries, { chainId: 1, token: USDC, tokenSymbol: "USDC" }),
    /PERINGATAN/,
  );
  assert.match(
    describePaymentPreference([], { chainId: 11155111, token: USDC, tokenSymbol: "USDC" }),
    /tidak memasang preferensi/,
  );
});
