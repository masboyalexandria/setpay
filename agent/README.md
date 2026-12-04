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
[4] watcher       polls scheduler tick + due plans (~30 s), dedup per
                  (planId, tick) — settlement currently executes via
                  demo/run-once through the executor below; wiring the
                  watch loop to trigger it is the final step in progress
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
```

## Run it

```bash
cd agent
npm install
npm test                       # 76 unit tests (parser, guardrails, routing, plans, executor)
npm run build
node dist/cli.js parse "bayar andi.eth 50 USDC tiap Jumat 4 kali"
node dist/cli.js ens-resolve setpaydemo.eth
node dist/cli.js plans
node dist/cli.js demo "pay 5 USDC to setpaydemo.eth every week, 4 times"
```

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
- ENSv2: `setpaydemo.eth` registered on Sepolia ENSv2
  (register tx `0xccaa7329c3bd260270715dcf7a40a83de9b30e38bad38ab1423b4b6c20a8fce1`),
  resolves via UniversalResolverV2 to the demo payee.
- Lasna plan: plan #2 created by the agent
  (tx `0xc1c4930334de2da27bf17b424439ae08571351c2ef15c82bec744bc129182cf2`).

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
