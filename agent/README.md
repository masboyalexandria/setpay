# SetPay Agent

Autonomous recurring-payment agent built during ETHGlobal Agentic Markets
(4–6 Dec 2026) on top of SetPay V2 (Continuity track). A subscriber describes
a subscription in plain language (English or Indonesian); the agent parses it
deterministically, resolves the payee (including ENSv2 pay-by-name), discovers
or creates the matching SetPay plan on Lasna, and settles every instalment
through the Uniswap API on Sepolia — under hard spending guardrails so no
payment can exceed what the subscriber approved.

Canonical submission documentation (audit table, guardrails, setup, AI
attribution) is in the [root README](../README.md); this file is the
module-level summary.

## What is new vs SetPay V2

SetPay V2 (pre-event) is the on-chain substrate: `SetPayVault` (plan registry
+ escrow on Lasna), `SetPaySchedulerV2` (Reactive Cron100 callbacks),
`SetPayPayout` (Sepolia float). Everything in `agent/` is new event work:
the intent parser, Uniswap API settlement, ENSv2 pay-by-name, guardrails,
plan discovery, CLI and tests.

## Architecture

```
"pay 5 USDC to setpaydemo.eth every week, 4 times"
        │
        ▼
[1] parser.ts     deterministic EN/ID intent parser — ambiguity is an
                  explicit rejection, never a guess
        │
        ▼
[2] ens.ts        pay-by-name via ENSv2 Universal Resolver (Sepolia);
                  unresolvable names are rejected, never substituted
        │
        ▼
[3] plans.ts      match/create the plan in the Lasna SetPayVault
                  (deposit -> createPlan at the scheduler's live tick) +
                  persistent local registry (lifecycle, ceiling,
                  schedule, idempotent settlement records)
        │
        ▼
[4] watch.ts      polls registry.dueInstalments() (~30 s), settles
                  agent-payer plans only through the executor below
                  (requireDue; foreign-payer plans incl. legacy #1
                  skipped; dedup per planId:index; kill switch stops
                  settlement, not the watcher; Lasna tick observed
                  read-only)
        │
        ▼
[5] settle.ts     guardrailed executor: per-instalment/per-plan-ceiling/
                  daily caps, payee+router allowlists, quote assertions
                  (routing, price impact, Permit2 ceiling), re-checks
                  before broadcast and before payment, reconcile-before-
                  retry — rejections are structured log events
        │
        ▼
[6] uniswap.ts    POST /check_approval -> POST /quote -> Permit2 EIP-712
                  signature -> POST /swap -> eth_call simulation ->
                  broadcast (calldata byte-for-byte) -> USDC to payee
        |
        v
[7] hedera.ts     Hedera leg (SETPAY_HEDERA=1): HSS HIP-1215 trigger
                  scheduled at plan creation; HCS audit message per
                  decision (completed or guardrail-refused); SPRC
                  receipt transfer per settlement (env-gated).
                  Failure-isolated — Hedera never blocks settlement
```

## Run it

```bash
cd agent
npm install
npm test                       # 121 unit tests (parser, guardrails, routing, plans, executor, watcher, hedera, ens)
npm run build
node dist/cli.js parse "bayar andi.eth 50 USDC tiap Jumat 4 kali"
node dist/cli.js ens-resolve setpaydemo.eth
node dist/cli.js plans
node dist/cli.js demo "pay 5 USDC to setpaydemo.eth every week, 4 times"
node dist/cli.js plan-create "pay 5 USDC to setpaydemo.eth every week, 4 times" --due-now
node dist/cli.js watch --iterations 2 --interval-ms 5000
SETPAY_HEDERA=1 node dist/cli.js watch --iterations 2   # + HCS audit per decision
node dist/cli.js hedera-status                          # Hedera leg state
node dist/cli.js hedera-audit 2 0 --wrap <wrapTxHash>   # backfill HCS audit, mirror-verified
node dist/cli.js hedera-schedule 2 --in-seconds 120 --wait  # HSS trigger + execution proof
```

The watcher settles each due instalment autonomously: ENS re-resolution
at settlement time, guardrails, Uniswap quote assertions, pay
simulation, then the USDC payment — every step logged as a structured
transition (`REQUESTED -> GUARDRAIL_PASSED/REFUSED -> EXECUTING ->
COMPLETED/FAILED` with a keccak256 result hash). Settlement records
persist in `agent/.setpay-settlements.json` (gitignored) so an
ambiguous pay outcome is reconciled after a restart, never blind-retried.
`SETPAY_KILL_SWITCH=1` or creating `agent/.setpay-kill-switch` pauses
settlement within one poll while the watcher keeps running.

Secrets are read from files/env at runtime and never printed or committed:
`AGENT_KEY_FILE` (agent operational wallet key, chmod 600),
`UNISWAP_API_KEY_FILE` / `UNISWAP_API_KEY`. Guardrails:
`AGENT_DAILY_CAP_USDC` (default 100), `SETPAY_KILL_SWITCH=1`.

## Uniswap integration — where to audit

- Client + settlement: `agent/src/uniswap.ts`
- Endpoints exercised live on Sepolia: `GET /tokens`, `POST /check_approval`,
  `POST /quote` (CLASSIC + WRAP routings), `POST /swap`
- Contract addresses + verification sources: `agent/deployments.sepolia.json`
- Demo evidence (Sepolia, testnet tokens; pool price is a testnet artifact,
  instalments are tiny by design):
  - Spike swap: `0x80abb1298b6e8e709ff8bd55fd686f3594104f710c7f854a0e65e935d7fb2f80`
  - WRAP via API: `0x84a66f4d5431697ebc3441d5b3e92512ab4c3f0b933446ba3144f231278befc7`
  - Instalment swap: `0xd127b64096008682170a4d32438f0e286db2227894a88794f2967841c2d4cb90`
  - USDC payment to payee: `0x2bf955381f7a825c4f27051a85760382d223f2b2ec654592dac283f9e70303e5`
  - Watch-loop instalment (autonomous, plan 2 instalment 0, 5 Dec 2026):
    WRAP `0x6daa4546c4087873f68e514425518d49d2876cfbaf2f7f26b06abac6004589d4`,
    swap `0xb6ce24dba91add8d2be3e44987eeb896221c46322f3b60a4fb81550c6deb2191`
    (CLASSIC, price impact 1.92, 0.0000001 WETH -> 39.326385 USDC),
    pay `0x76870cf593ea1e2f2ebd474efee15fc30e0f7354e7739105912f0791aea4578a`
    (5 USDC; payee 15 -> 20 USDC), result hash
    `0x37c34392bb530f2c10eb4d0c48378b2230f6bda96b14c99bd60371d99bf7b4a5`.
    The watcher observed legacy Lasna plan #1 as due on-chain in the same
    polls and skipped it (foreign payer) — it settles agent-payer plans only.
- ENSv2: `setpaydemo.eth` registered on Sepolia ENSv2
  (register tx `0xccaa7329c3bd260270715dcf7a40a83de9b30e38bad38ab1423b4b6c20a8fce1`),
  resolves via the canonical UR proxy to the demo payee; re-resolved at
  settlement (changed resolution = refusal). Agent namespace live
  5 Dec: UserRegistry `0x30D894a3d79D2cf8BF1DFA6f7E07102D85453DE9`,
  `agent.setpaydemo.eth` → agent wallet, ENSIP-26 identity records,
  ENSIP-31 payment-preference on the parent, ERC-8004 agent #11632 with
  a verified ENSIP-25 loop, EAC hot key scoped to `setpay:status`
  (out-of-scope writes refused), ENSIP-28 owned-account Consent proof.
  Verify everything read-only: `node ens-verify-live.mjs` (19 checks).
  Write scripts: `ens-live.mjs`, `ens-8004.mjs`, `ens-eac.mjs`,
  `ens-28.mjs` (all simulate-before-broadcast). Full audit section in
  the root README.
- Lasna plan: plan #2 created by the agent
  (tx `0xc1c4930334de2da27bf17b424439ae08571351c2ef15c82bec744bc129182cf2`).

## Hedera integration — where to audit

- Module: `agent/src/hedera.ts` (injected EVM/SDK clients; unit tests in
  `agent/test/hedera.test.mjs` run with fakes, no network). Wiring:
  executor audit hook in `agent/src/settle.ts` (publishes on COMPLETED
  and on every guardrail refusal), trigger scheduling in `plan-create`,
  hook pass-through in `agent/src/watch.ts`, CLI commands
  `hedera-status` / `hedera-audit` / `hedera-schedule` in
  `agent/src/cli.ts`.
- HSS (HIP-1215): `InstalmentTrigger` `0x301c3004a06DF8ACCE661cfb39CdE7B4aCA6D567`
  (0.0.11730879) schedules `ping()` via `scheduleCall` on `0x16b`.
  Spike proof: schedule `0.0.11730884` executed at the exact scheduled
  second, `dueCount` 0 → 1. Measured schedule-create fee 2.5702 HBAR
  (operator); execution ≈0.12 HBAR paid by the contract. The integrated
  path preflights the operator balance (minimum 3.1 HBAR incl. Hashio
  intrinsic headroom) and records the blocker on the plan when short —
  at integration time the operator held 2.6124 HBAR, so the integrated
  schedule awaits the same faucet top-up as the HTS leg (checkpoint
  6 Dec 12:00 WITA). One top-up unblocks both.
- HCS: topic `0.0.11730908`. Seq 1 = spike demo-run-3 decision. Seq 2
  (5 Dec, integrated `hedera-audit` path) = watcher instalment plan 2
  #0 — WRAP `0x6daa4546c4087873f68e514425518d49d2876cfbaf2f7f26b06abac6004589d4`,
  swap `0xb6ce24dba91add8d2be3e44987eeb896221c46322f3b60a4fb81550c6deb2191`
  (CLASSIC, price impact 1.92), pay
  `0x76870cf593ea1e2f2ebd474efee15fc30e0f7354e7739105912f0791aea4578a`,
  result hash `0x37c34392bb530f2c10eb4d0c48378b2230f6bda96b14c99bd60371d99bf7b4a5`,
  payee 15 → 20 USDC; submit tx `0.0.11716800@1796404564.730113233`,
  consensus `1796404569.677113065`, content read back via mirror node.
  Cost ≈0.015 HBAR per audit message.
- HTS: SPRC receipt transfer implemented, env-gated OFF
  (`HEDERA_RECEIPT_TOKEN_ID` unset → typed `not-configured`, no network
  call). Token create (~21 HBAR) pending faucet top-up; payee account
  `0.0.11730938` already created. Not claimed as done.
- Failure isolation: Hedera errors are caught, logged as structured
  events, and recorded on the settlement/plan record (`hedera.errors`);
  they never block, delay past their own call, or reverse a settlement.
  Enable with `SETPAY_HEDERA=1`; the agent key file controls the
  Hedera operator account `0.0.11716800` (EVM
  `0xDa73D520b61D41629ae133F4cf0C1d563eD85123`).

## Guardrails (approve a ceiling, pay per use)

The subscriber approves a ceiling — plan amount × payments — and the agent
only executes due instalments inside it, mirroring the Permit2 `upto`
pattern: per-instalment cap = `plan.amount`, per-plan cap =
`plan.amount × plan.payments`, a daily wallet cap, a payee allowlist (USDC
proceeds only to the active plan's payee), a router allowlist (swap txs only
to Universal Router 2.1.2, plus the WETH contract itself for WRAP/UNWRAP),
and a kill switch. Every rejection emits a structured log event with the
reason, plan id, amount and destination.

## AI attribution

Code in `agent/` was written by Maya, an AI agent, under Mas's direction
during the event window. Mas owns product direction, track selection,
review and final testing of the application. SetPay V2 contracts predate the
event and are unchanged.
