import { test } from "node:test";
import assert from "node:assert/strict";
import { parseIntent, ParseRejection } from "../dist/parser.js";

const ADDR = "0xDa73D520b61D41629ae133F4cf0C1d563eD85123";

test("EN: weekly USDC to address, 5 times", () => {
  const i = parseIntent(`pay 0.05 USDC to ${ADDR} every week, 5 times`);
  assert.equal(i.payee, ADDR.toLowerCase());
  assert.equal(i.amountWei, 50000n);
  assert.equal(i.tokenSymbol, "USDC");
  assert.equal(i.intervalSeconds, 604800);
  assert.equal(i.payments, 5);
});

test("EN: daily DAI, 3x shorthand", () => {
  const i = parseIntent(`send 10 DAI to ${ADDR} daily 3x`);
  assert.equal(i.amountWei, 10n * 10n ** 18n);
  assert.equal(i.intervalSeconds, 86400);
  assert.equal(i.payments, 3);
});

test("EN: every 2 hours WETH", () => {
  const i = parseIntent(`pay 0.01 WETH to ${ADDR} every 2 hours, 6 times`);
  assert.equal(i.intervalSeconds, 7200);
  assert.equal(i.payments, 6);
});

test("EN: every Friday is weekly", () => {
  const i = parseIntent(`pay 5 USDC to ${ADDR} every Friday, 4 times`);
  assert.equal(i.intervalSeconds, 604800);
});

test("EN: one-time payment", () => {
  const i = parseIntent(`pay 2 USDC to ${ADDR} once`);
  assert.equal(i.intervalSeconds, 0);
  assert.equal(i.payments, 1);
});

test("EN: monthly UNI", () => {
  const i = parseIntent(`pay 3 UNI to ${ADDR} monthly, 2 times`);
  assert.equal(i.intervalSeconds, 2592000);
  assert.equal(i.tokenSymbol, "UNI");
});

test("ID: bayar nama .eth tiap Jumat, 4 kali", () => {
  const i = parseIntent("bayar andi.eth 50 USDC tiap Jumat 4 kali");
  assert.equal(i.payeeName, "andi.eth");
  assert.equal(i.payee, null);
  assert.equal(i.amountWei, 50_000_000n);
  assert.equal(i.intervalSeconds, 604800);
  assert.equal(i.payments, 4);
});

test("ID: setiap hari, koma desimal", () => {
  const i = parseIntent(`bayar 0,05 USDC ke ${ADDR} setiap hari 5 kali`);
  assert.equal(i.amountWei, 50000n);
  assert.equal(i.intervalSeconds, 86400);
});

test("ID: setiap 2 jam", () => {
  const i = parseIntent(`kirim 1 WETH ke ${ADDR} setiap 2 jam 3 kali`);
  assert.equal(i.intervalSeconds, 7200);
});

test("ID: sekali (one-time)", () => {
  const i = parseIntent(`bayar 7 USDC ke ${ADDR} sekali`);
  assert.equal(i.payments, 1);
  assert.equal(i.intervalSeconds, 0);
});

test("registry name resolves to its address", () => {
  const i = parseIntent("pay Alice 5 USDC every day, 2 times", { registry: { Alice: ADDR } });
  assert.equal(i.payee, ADDR);
  assert.equal(i.payeeName, "Alice");
});

test("summary is human-readable", () => {
  const i = parseIntent("bayar andi.eth 50 USDC tiap Jumat 4 kali");
  assert.match(i.summary, /50 USDC/);
  assert.match(i.summary, /andi\.eth/);
  assert.match(i.summary, /4 payments/);
});

// --- Explicit rejections: the parser never guesses ---

test("reject: missing amount/token", () => {
  assert.throws(() => parseIntent(`pay ${ADDR} every day 2 times`), ParseRejection);
});

test("reject: unknown token", () => {
  assert.throws(() => parseIntent(`pay 5 DOGE to ${ADDR} every day 2 times`), /token tidak dikenal/);
});

test("reject: invalid 0x address (too short)", () => {
  assert.throws(() => parseIntent("pay 5 USDC to 0x1234 every day 2 times"), /alamat tidak valid/);
});

test("reject: missing payee", () => {
  assert.throws(() => parseIntent("pay 5 USDC every day 2 times"), /penerima tidak ditemukan/);
});

test("reject: two payees are ambiguous", () => {
  assert.throws(
    () => parseIntent(`pay 5 USDC to ${ADDR} and andi.eth every day 2 times`),
    /lebih dari satu penerima/,
  );
});

test("reject: missing interval", () => {
  assert.throws(() => parseIntent(`pay 5 USDC to ${ADDR} 2 times`), /interval tidak ditemukan/);
});

test("reject: missing payment count", () => {
  assert.throws(() => parseIntent(`pay 5 USDC to ${ADDR} every day`), /jumlah pembayaran tidak disebutkan/);
});

test("reject: two amounts are ambiguous", () => {
  assert.throws(
    () => parseIntent(`pay 5 USDC or 6 USDC to ${ADDR} every day 2 times`),
    /lebih dari satu jumlah/,
  );
});

test("reject: once contradicts 3 payments", () => {
  assert.throws(() => parseIntent(`pay 5 USDC to ${ADDR} once 3 times`), /bertentangan/);
});

test("reject: zero amount", () => {
  assert.throws(() => parseIntent(`pay 0 USDC to ${ADDR} every day 2 times`), ParseRejection);
});

test("reject: empty sentence", () => {
  assert.throws(() => parseIntent("   "), ParseRejection);
});

test("ENS subname payee parses whole (agent.setpaydemo.eth)", () => {
  const i = parseIntent("pay 5 USDC to agent.setpaydemo.eth every week, 4 times");
  assert.equal(i.payeeName, "agent.setpaydemo.eth");
  assert.equal(i.payee, null);
});

test("DNS name payee parses (resolution decides later, not the parser)", () => {
  const i = parseIntent("pay 5 USDC to budi.xyz every week, 4 times");
  assert.equal(i.payeeName, "budi.xyz");
});

test("decimal amount is not mistaken for a name", () => {
  const i = parseIntent(`pay 5.5 USDC to ${ADDR} every week, 4 times`);
  assert.equal(i.amountHuman, "5.5");
  assert.equal(i.payeeName, null);
});

test("two names are ambiguous", () => {
  assert.throws(
    () => parseIntent("pay 5 USDC to andi.eth or budi.eth every week, 4 times"),
    /ambigu/,
  );
});
