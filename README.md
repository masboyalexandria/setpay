# SetPay — Set It and Forget It Recurring Payments

**Track: "Set It and Forget It" — Reactive Omni Buildathon (SetPay V2, live since 17 Nov 2026)**
**Extended at ETHGlobal Agentic Markets (4–7 Dec 2026, Continuity track): SetPay Agent — see the next section.**

SetPay is a recurring-payments system that runs entirely on-chain. You deposit
funds once, describe a payment plan — *who gets paid, how much, how often, how
many times* — and then you walk away. No keepers, no bots, no server, nobody
has to remember to press a button: a Reactive Smart Contract wakes itself up
on schedule and pays, every time, until the plan finishes — at which point it
switches itself off.

## Judge quick links

| | |
| --- | --- |
| 🎬 Demo video (2:26) | https://www.youtube.com/watch?v=2OfS4bA7v3Y |
| 🏆 DoraHacks submission | https://dorahacks.io/build/52088 — track "Set It and Forget It" |
| 🧪 Tests | 22 passing (15 V1 + 7 V2) — run `forge test` |
| ⛓️ Live proof | A real plan paid 3 instalments autonomously, then the scheduler unsubscribed itself — full transaction trail in [Deployment (live)](#deployment-live) |

Live contracts (all four verified on Sourcify, exact match):

- **SetPayVault** (Lasna, plan registry): `0x46Bcf7E15420B3D3336B8a2257708d0953817CF6` — [Lasna explorer](https://lasna.reactscan.net/address/0x46Bcf7E15420B3D3336B8a2257708d0953817CF6)
- **SetPaySchedulerV2** (Lasna, live): `0x77404b64517faecCf332daFB22e5546C6A407213` — [Lasna explorer](https://lasna.reactscan.net/address/0x77404b64517faecCf332daFB22e5546C6A407213)
- **SetPayPayout** (Ethereum Sepolia, live): `0x2424639753F73b56781127522Cf8b61F0905d03c` — [Sepolia Etherscan](https://sepolia.etherscan.io/address/0x2424639753F73b56781127522Cf8b61F0905d03c)

Subscriptions, rent splits, salary drips, allowance for a kid, dollar-cost
averaging into a savings pot: all of them are "remember to pay X every Y" —
exactly the kind of chore that should be set once and forgotten.

## SetPay Agent — ETHGlobal Agentic Markets (Continuity)

SetPay Agent is the new layer built during ETHGlobal Agentic Markets on top
of SetPay V2. A subscriber describes a recurring payment in one plain
sentence — *"pay 5 USDC to setpaydemo.eth every week, 4 times"* (English or
Indonesian) — and the agent turns it into a guarded, self-executing
subscription: it parses the intent deterministically, resolves the payee by
ENSv2 name, discovers or creates the matching plan, and at every due
instalment converts the funding token through the **Uniswap API** on Sepolia
and pays the USDC to the payee — under hard spending caps, so **no payment
can exceed what the subscriber approved**.

### Audit in one click (live Sepolia evidence, 4 Dec 2026)

All transactions below are real testnet executions from the build window.
Sepolia pool prices are testnet artifacts (0.00001 WETH quoted ≈ 3,825
USDC), so instalment funding sizes are tiny by design — the USDC amounts
paid are exact.

| What | Transaction |
| --- | --- |
| Spike swap via Uniswap API (WETH→USDC, `CLASSIC`) | [`0x80abb129…b2f80`](https://sepolia.etherscan.io/tx/0x80abb1298b6e8e709ff8bd55fd686f3594104f710c7f854a0e65e935d7fb2f80) |
| WRAP (ETH→WETH) via Uniswap API | [`0x84a66f4d…befc7`](https://sepolia.etherscan.io/tx/0x84a66f4d5431697ebc3441d5b3e92512ab4c3f0b933446ba3144f231278befc7) |
| Instalment swap #1 | [`0x5e5e7f98…d2f30`](https://sepolia.etherscan.io/tx/0x5e5e7f9814997bc8f5b43fc30576ef739011ab04d03b80f7769298a33e1d2f30) |
| Instalment swap #2 | [`0x97972bcc…f480`](https://sepolia.etherscan.io/tx/0x97972bcc1ad74cf807add9b1f9b88cb120422664341c87d35246d3a5fe80f480) |
| Instalment swap #3 | [`0xd127b640…b90`](https://sepolia.etherscan.io/tx/0xd127b64096008682170a4d32438f0e286db2227894a88794f2967841c2d4cb90) |
| Instalment #3 payment (payee 10 → 15 USDC) | [`0x2bf95538…e5`](https://sepolia.etherscan.io/tx/0x2bf955381f7a825c4f27051a85760382d223f2b2ec654592dac283f9e70303e5) |
| Watch instalment swap (autonomous, 5 Dec) | [`0xb6ce24db…191`](https://sepolia.etherscan.io/tx/0xb6ce24dba91add8d2be3e44987eeb896221c46322f3b60a4fb81550c6deb2191) |
| Watch instalment payment (payee 15 → 20 USDC) | [`0x76870cf5…a8a`](https://sepolia.etherscan.io/tx/0x76870cf593ea1e2f2ebd474efee15fc30e0f7354e7739105912f0791aea4578a) |
| Hedera-triggered instalment (plan 3, payee 20 → 26 USDC) | swap [`0x2da09041…f3`](https://sepolia.etherscan.io/tx/0x2da09041a6133ea6f6730bbca8f9aa2446c79c21e9ce99d4fb71355ab9b1b4f3), pay [`0x21d8f5ff…cd`](https://sepolia.etherscan.io/tx/0x21d8f5ff9ef69af79b30caacf0a171ae1d1fd949b288cc85941001f1a94e9cd) — HSS schedule [`0.0.11732492`](https://hashscan.io/testnet/schedule/0.0.11732492), HCS seq 3, SPRC receipt 600 units (see Hedera proof table) |
| ENSv2 registration of `setpaydemo.eth` | [`0xccaa7329…ce1`](https://sepolia.etherscan.io/tx/0xccaa7329c3bd260270715dcf7a40a83de9b30e38bad38ab1423b4b6c20a8fce1) |
| ENS agent namespace: UserRegistry + `agent.setpaydemo.eth` + records (5 Dec) | deploy [`0xe26f9d07…b4a`](https://sepolia.etherscan.io/tx/0xe26f9d07770323cfadd59110dff447ce1b6128c9b263d92cd114d0532ad83b4a), register [`0x0e66a582…3df`](https://sepolia.etherscan.io/tx/0x0e66a582712bbc769fb3977c2ddaf47a2b3bab19def583ac63e2fe114f8d03df), records [`0x2c83c080…ca8`](https://sepolia.etherscan.io/tx/0x2c83c08092fff63349dad40be242949ccf611374717e68b898d1da2217af4ca8) — see ENS audit section |
| ERC-8004 agent registration #11632 + ENSIP-25 loop | register [`0x19236b77…9ef`](https://sepolia.etherscan.io/tx/0x19236b774e86951e3221eec8a639bdea155aec8ae11ed2f603bf3318c088a9ef), ENSIP-25 record [`0x48cb7643…523`](https://sepolia.etherscan.io/tx/0x48cb76438051fdaecb07197cd6161f05e56a3b5db26f9502739b2a961be04523) |
| EAC narrow grant: hot key writes `setpay:status` only | grant [`0x9b48b4d0…3bd`](https://sepolia.etherscan.io/tx/0x9b48b4d0ebb029b987a20c82d8f3065ecd82f2013c9bbd6f3cdad380699f03bd), in-scope write [`0xf3aefe0a…688`](https://sepolia.etherscan.io/tx/0xf3aefe0aeb45d2ba8e2e2154a94dc3815d9d11e15dd9cd1231459c3236f15688); `setAddr` + other-key writes refused (`EACUnauthorizedAccountRoles`) |
| ENSIP-28 owned-account listing + Consent proof | [`0xf978cfda…5c9`](https://sepolia.etherscan.io/tx/0xf978cfda51b7808ff5c4be8288b50273e790b26e16c5bff522baa1f961a085c9) (proof ecrecovers to the agent wallet) |
| Plan #2 created by the agent (Lasna) | [`0xc1c49303…f2`](https://lasna.reactscan.net/tx/0xc1c4930334de2da27bf17b424439ae08571351c2ef15c82bec744bc129182cf2) |

Three full instalments settled end-to-end in the demo runs: the payee
(`setpaydemo.eth` → `0x278808062B12017Ed6418AD1D608Ff842031120b`) went
0 → 5 → 10 → 15 USDC. A fourth instalment was then settled autonomously
by the `watch` loop through the executor (5 Dec; ENS re-resolved at
settlement time, quote assertions and pay simulation passed before
broadcast, result hash recorded), taking the payee 15 → 20 USDC with no
double-pay on the following poll. Full hashes and the build evidence trail are in
[`docs/BUILD-LOG.md`](docs/BUILD-LOG.md); Uniswap API feedback is in
[`FEEDBACK.md`](FEEDBACK.md).

### What is old vs what is new

| | SetPay V2 (pre-event, live since 17 Nov 2026) | SetPay Agent (new, built 4–6 Dec 2026) |
| --- | --- | --- |
| Where | `src/`, `script/`, `test/` | `agent/` (TypeScript/Node) |
| What | On-chain substrate: `SetPayVault` plan registry + escrow on Lasna, `SetPaySchedulerV2` Reactive Cron100 callbacks, `SetPayPayout` Sepolia float | Intent parser (EN/ID), ENSv2 pay-by-name, plan discovery + persistent plan registry, due watcher, guardrailed settlement executor, Uniswap API settlement, CLI |
| Proof | Demo plan #1 ran to completion unattended (below) | Tx table above; 121/121 agent unit tests, 30/30 contract tests |
| Changed? | Contracts unchanged by the event work | All of `agent/` is event work |

### Architecture

```
"pay 5 USDC to setpaydemo.eth every week, 4 times"
        │
        ▼
[1] parser.ts     deterministic EN/ID intent parser — ambiguity is an
                  explicit rejection, never a guess; holds no keys
        │
        ▼
[2] ens.ts        pay-by-name via ENSv2 Universal Resolver (Sepolia);
                  unresolvable names are rejected, never substituted;
                  re-resolved at settlement time (a changed resolution
                  refuses payment)
        │
        ▼
[3] plans.ts      match/create the plan in the Lasna SetPayVault +
                  persistent local registry (lifecycle, ceiling,
                  schedule, idempotent settlement records)
        │
        ▼
[4] watch.ts      polls registry.dueInstalments() (~30 s), settles due
                  agent-payer plans through the executor; foreign-payer
                  plans are skipped and logged, never touched
        │
        ▼
[5] settle.ts     guardrailed executor: caps + allowlists + quote
                  assertions, re-checked against fresh state before
                  broadcast and again before payment;
                  reconcile-before-retry on ambiguous failure
        │
        ▼
[6] uniswap.ts    POST /check_approval → POST /quote → Permit2 EIP-712
                  signature → POST /swap → eth_call simulation →
                  broadcast (calldata byte-for-byte) → USDC to payee
        │
        ▼
[7] hedera.ts     HSS (HIP-1215) holds the instalment due-time on-chain
                  (trigger scheduled at plan creation); every decision
                  — completed or guardrail-refused — is published to
                  the HCS audit topic; SPRC receipt transfer per
                  settlement (env-gated until the token exists).
                  Failure-isolated: Hedera never blocks settlement
```

Current state, stated plainly: the `watch` loop settles due instalments
autonomously through the executor — proven live on Sepolia on 5 Dec
(plan 2, instalment 0: WRAP → CLASSIC swap → 5 USDC paid, payee 15 → 20
USDC; tx hashes in the audit table above). Settlement is deduplicated per
`planId:index`, persisted across restarts, and paused by the kill switch
without stopping the watcher. Honest limits: the watcher settles on the
local registry's wall-clock schedule (the Lasna vault tick is observed
read-only, not gating, and Sepolia settlement is not yet written back to
the vault); failed instalments retry each poll without backoff; the
watcher is proven in CLI iterations mode, not yet as a supervised daemon.
Legacy plan #1 (different payer, native denomination) is never touched by
the agent.

### Guardrails — the headline feature

An agent that can move money needs limits it cannot talk its way past.
SetPay Agent's guardrails are enforced in the settlement module, outside
the parser, and every rejection is a structured log event (reason, plan
id, amount, destination):

- **Approve a ceiling, pay per use.** The subscriber approves a ceiling —
  plan amount × payments. The agent only executes due instalments inside
  it: per-instalment cap = plan amount, per-plan cap = remaining ceiling,
  plus a daily wallet cap (`AGENT_DAILY_CAP_USDC`, default 100). An
  instalment that would breach any cap is refused, never partially paid.
- **Allowlists.** USDC proceeds go only to the active plan's payee. Swap
  transactions go only to Universal Router 2.1.2 — plus the WETH contract
  itself for `WRAP`/`UNWRAP`, whose `/swap` transaction targets WETH
  `deposit()` (a real API behaviour our first allowlist caught; see
  `FEEDBACK.md`).
- **Quote assertions before signing.** Routing must be `CLASSIC` for
  settlement (`DUTCH_V2`/`DUTCH_V3` — UniswapX — are rejected explicitly
  on testnet, where they have no fillers); `priceImpact` must be present
  and within a configured bound; quote tokens, amount and swapper must
  match the plan; the Permit2 spender and amount must not exceed the
  instalment ceiling.
- **Double re-check.** Guardrails are validated when the quote is built
  and again against fresh state immediately before broadcast and before
  payment. A plan cancelled mid-flight, a spent cap, or an ENS resolution
  that changed since approval → refused, not executed on stale checks.
- **Simulate, then broadcast.** Both the swap and the USDC payment are
  `eth_call`-simulated first; API calldata is broadcast byte-for-byte,
  never modified. Quotes older than 30 seconds are refreshed, not sent.
- **Reconcile-before-retry.** If a payment's outcome is ambiguous, the
  executor reconciles first (payment receipt → payee balance evidence)
  before any retry. A reverted payment retries only the payment leg —
  the swap is never repeated — and a completed instalment replays
  idempotently without moving money. Each instalment record is keyed
  `planId:index` and carries a keccak256 result hash as audit evidence.
- **Kill switch.** `SETPAY_KILL_SWITCH=1` halts settlement execution
  without stopping the watcher.

### Governed accounts: who may do what

| Role | Who | Authority |
| --- | --- | --- |
| Owner | Subscriber | Creates/cancels plans, sets caps — the only policy changer |
| Requester | Parser | Produces structured intent; holds no keys, moves no money |
| Approver | Settlement guardrails | Validates caps, allowlists and quote assertions; can refuse |
| Broadcaster | Agent wallet | Signs and broadcasts only operations that passed the gate |

The Permit2 signature is the ceiling approval (meta-sign); the agent's
broadcast is the execution (meta-execute) — two actions, two authorities.
Routine instalments inside an approved ceiling execute immediately; they
are not timelocked. This separation is implemented in the agent's software
architecture; no third-party governed-account SDK is integrated in this
build. The agent wallet is a dedicated operational wallet holding only
the funds of plans it serves — never the subscriber's keys.

### Uniswap integration — where to audit

- Client + settlement: [`agent/src/uniswap.ts`](agent/src/uniswap.ts);
  executor and guardrails: [`agent/src/settle.ts`](agent/src/settle.ts)
- Endpoints exercised live on Sepolia: `GET /tokens`,
  `POST /check_approval` (142–749 ms), `POST /quote` (477–1,132 ms,
  routings `CLASSIC` + `WRAP`), `POST /swap` (~211 ms). `/order` was
  never called (no UniswapX fillers on testnet).
- Headers: `x-api-key`, `x-universal-router-version: 2.1.2`,
  `X-Agent-Info` attribution; Permit2 left on (its signature is part of
  the per-instalment evidence chain). Only `UpstreamTimeoutError` is
  retried unchanged, per the docs.
- Contract addresses with verification sources:
  [`agent/deployments.sepolia.json`](agent/deployments.sepolia.json) —
  Universal Router 2.1.2 `0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3`
  cross-checked three ways (Supported Chains page, the Permit2 spender in
  the live quote's `permitData`, the `to` of the live `/swap` response);
  Permit2 `0x000000000022D473030F116dDEE9F6B43aC78BA3`; USDC
  `0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8` and WETH
  `0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14` verified on-chain via
  `symbol()`/`decimals()`.
- Client types were handwritten from live response shapes, not generated
  from the OpenAPI spec. Feedback for the Uniswap team — including the
  `permitData` `primaryType` gap and the WRAP-targets-WETH behaviour — is
  in [`FEEDBACK.md`](FEEDBACK.md).

### ENSv2 pay-by-name + agent identity — where to audit

ENS does real work in SetPay Agent: subscribers pay **by name**, the
agent re-resolves the name at settlement time and refuses to pay if the
resolution changed, and the agent itself lives in an ENSv2 namespace
with standards-based identity records. Every claim below is checked by
[`agent/ens-verify-live.mjs`](agent/ens-verify-live.mjs) — run it and
all 19 checks pass against live Sepolia state (5 Dec 2026).

**Pay-by-name (the payment path).** `setpaydemo.eth` is registered on
ENSv2 Sepolia (commit–reveal with MockUSDC; register tx
[`0xccaa7329…ce1`](https://sepolia.etherscan.io/tx/0xccaa7329c3bd260270715dcf7a40a83de9b30e38bad38ab1423b4b6c20a8fce1))
and resolves to the demo payee
`0x278808062B12017Ed6418AD1D608Ff842031120b`. Resolution goes through
the canonical Universal Resolver proxy
(`0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`) with UniversalResolverV2
(`0x24e1d8e068620b647ca097f961a61055f4f42d72`) as explicit fallback;
the resolver the UR actually used is recorded in settlement evidence
(ENSv2 vs legacy-mirror labelled honestly). The parser accepts
subnames and DNS names with ENSIP-15 normalization; unresolvable or
changed resolutions are explicit refusals, never silent fallbacks.
New ENSv2 names need a per-account Permissioned Resolver (ours:
`0xf74eb8dC32c22377b0FC0DF1cf370172Cf828E32`) — the legacy
PublicResolver path reverts for them.

**Agent namespace (ENSv2 subregistry).** A UserRegistry proxy
(`0x30D894a3d79D2cf8BF1DFA6f7E07102D85453DE9`, deploy
[`0xe26f9d07…b4a`](https://sepolia.etherscan.io/tx/0xe26f9d07770323cfadd59110dff447ce1b6128c9b263d92cd114d0532ad83b4a))
is linked under `setpaydemo.eth` (`setSubregistry`
[`0x5c8309b1…33a`](https://sepolia.etherscan.io/tx/0x5c8309b176d285c0e7f39befeb4084b2cf535f70a5b8f9dbeecb2a5da6a833a6),
`setParent`
[`0xd7261eb0…245`](https://sepolia.etherscan.io/tx/0xd7261eb0472072a14b4e2e7be61c89f22fee0878c97ab5a7017cb45c0399a245)),
and `agent.setpaydemo.eth` is registered in it
([`0x0e66a582…3df`](https://sepolia.etherscan.io/tx/0x0e66a582712bbc769fb3977c2ddaf47a2b3bab19def583ac63e2fe114f8d03df)),
resolving to the agent wallet
`0xDa73D520b61D41629ae133F4cf0C1d563eD85123`. Records written in one
multicall
([`0x2c83c080…ca8`](https://sepolia.etherscan.io/tx/0x2c83c08092fff63349dad40be242949ccf611374717e68b898d1da2217af4ca8)),
each read back through the UR:

| Record | Standard | Value (live) |
| --- | --- | --- |
| `agent.setpaydemo.eth` addr | ENSIP-1/9 | agent wallet `0xDa73…5123` |
| text `alias` / `description` | ENSIP-12/18 | "SetPay Agent" + one-line description |
| text `agent-context` | ENSIP-26 | JSON: task, chains, tokens, CLI interface, guardrails, settlement rails |
| text `agent-endpoint[web]` | ENSIP-26 | this repo (no fake `agent-endpoint[mcp]` — the agent is a CLI) |
| text `setpay:status` | — (EAC-scoped, below) | written by the hot key, not the owner |
| data `payment-preference` on `setpaydemo.eth` | ENSIP-31 (ERC-7930) | USDC Sepolia, then native ETH Sepolia — read at plan confirmation; off-list tokens warn explicitly |
| text `agent-registration[…][11632]` | ENSIP-25 | `1` (loop below) |
| data `accounts[11155111]` + proof | ENSIP-28 | agent wallet listed; Consent proof ecrecovers to it (expires 2027-06-04) |

**ERC-8004 + ENSIP-25 loop (VERIFIED).** The agent is registered in
the Sepolia IdentityRegistry
(`0x8004a818bfb912233c491871b3d84c89a494bd9e`) as **agent #11632**
(register
[`0x19236b77…9ef`](https://sepolia.etherscan.io/tx/0x19236b774e86951e3221eec8a639bdea155aec8ae11ed2f603bf3318c088a9ef),
`setAgentURI`
[`0xf2ee89e5…8fc`](https://sepolia.etherscan.io/tx/0xf2ee89e578b5caa2baab7c0bf9a5c84f3f33fd1819b0f1537e7e82a73dba98fc)).
The registration file's ENS service names `agent.setpaydemo.eth`, its
`registrations[]` points back at the registry + agentId, and the
ENSIP-25 text record on the name is `1`
([`0x48cb7643…523`](https://sepolia.etherscan.io/tx/0x48cb76438051fdaecb07197cd6161f05e56a3b5db26f9502739b2a961be04523))
— both directions verify, so the identity claim is mutual, not
self-asserted.

**EAC narrow grant (allowed vs refused, both live).** A second
operational hot key (`0xcf39848A07Af38f460Bfd53842C89B07575f7861`)
holds `ROLE_SET_TEXT` scoped by `authorizeTextRoles` to exactly one
(name, key) pair: `setpay:status` on `agent.setpaydemo.eth` (grant
[`0x9b48b4d0…3bd`](https://sepolia.etherscan.io/tx/0x9b48b4d0ebb029b987a20c82d8f3065ecd82f2013c9bbd6f3cdad380699f03bd)).
Its in-scope write is a real transaction
([`0xf3aefe0a…688`](https://sepolia.etherscan.io/tx/0xf3aefe0aeb45d2ba8e2e2154a94dc3815d9d11e15dd9cd1231459c3236f15688));
its `setAddr` and `setText("description")` attempts revert with
`EACUnauthorizedAccountRoles` (simulated in
[`agent/ens-eac.mjs`](agent/ens-eac.mjs), re-checked by
`ens-verify-live.mjs`). The hot key holds no addr/admin role — EAC
scopes record writes; spending guardrails remain the settlement
module's job.

**ENSIP-28 owned account.** `accounts[11155111]` on
`agent.setpaydemo.eth` lists the agent wallet, with an EIP-712
`Consent` proof (domain "ENS Name Owned Accounts", Sepolia separator
`0x0e8de794…9cd6`) signed by the listed account itself; verification
reconstructs the struct and ecrecovers to the agent wallet
(multicall
[`0xf978cfda…5c9`](https://sepolia.etherscan.io/tx/0xf978cfda51b7808ff5c4be8288b50273e790b26e16c5bff522baa1f961a085c9)).
Per ENSIP-28 this is an ownership association, **not** a payment
address — payments keep using the name's addr records.

Reproduce: `node agent/ens-verify-live.mjs` (read-only, 19 checks).
Write paths: [`agent/ens-live.mjs`](agent/ens-live.mjs) (namespace +
records), [`agent/ens-8004.mjs`](agent/ens-8004.mjs),
[`agent/ens-eac.mjs`](agent/ens-eac.mjs),
[`agent/ens-28.mjs`](agent/ens-28.mjs) — all simulate-before-broadcast.
Primary-name (reverse) registration is future work; nothing above
depends on it.

### Hedera leg — scheduled trigger + decision audit trail (Smartest DeFi Agent)

Hedera is integrated into the agent runtime (`agent/src/hedera.ts`,
enabled with `SETPAY_HEDERA=1`) in three load-bearing roles, all proven
live on Hedera testnet. Evidence trail:
[`docs/HEDERA-SPIKE.md`](docs/HEDERA-SPIKE.md).

- **HSS Schedule Service (HIP-1215) is the instalment trigger.** On plan
  creation the agent schedules the instalment-0 trigger through the
  `InstalmentTrigger` contract
  ([`0xaBA7e25C…2a22`](https://hashscan.io/testnet/contract/0.0.11732472),
  V2: owner-only scheduling + owner withdraw of the execution float via
  the HTS precompile — plain value CALLs revert on Hedera, verified
  live), which calls `scheduleCall` on the HSS system contract `0x16b`;
  Hedera executes the scheduled `ping()` at the due second with the
  contract as payer — the due-time is held on-chain, no off-chain keeper
  remembers it. The agent watches the due event and runs its guardrailed
  Sepolia settlement. Proven end to end on plan 3: schedule
  [`0.0.11732492`](https://hashscan.io/testnet/schedule/0.0.11732492)
  executed at the exact scheduled second, then the watcher settled the
  instalment on Sepolia.
- **HCS is the public decision audit trail.** Every instalment decision
  the executor reaches — completed **or guardrail-refused** — is
  published as one consensus message on topic
  [`0.0.11730908`](https://hashscan.io/testnet/topic/0.0.11730908)
  carrying the plan, the guardrail outcome (with refusal code + reason),
  the Uniswap routing/price-impact, the WRAP/swap/pay tx hashes, the
  settlement result hash, and the HSS schedule ref. A refusal leaves the
  same public trail as a payment.
- **Failure isolation:** a Hedera failure never blocks or reverses a
  Sepolia settlement. The audit hook runs after the settlement is final,
  catches its own errors, and records them on the settlement record
  (`hedera.errors`); scheduling failures are recorded on the plan the
  same way. Settlement proceeds on the registry schedule regardless.
- **How the agent decides:** the parser proposes a plan; the executor
  re-resolves the ENS payee, asserts the Uniswap quote (routing,
  price-impact bound, Permit2 ceiling), re-checks caps/allowlists against
  fresh state before broadcast and again before payment, simulates the
  USDC transfer, and only then settles — refusing (and publishing the
  refusal to HCS) on any breach. Ambiguous failures are reconciled
  against receipts/payee balance before any retry, and a retry only
  re-runs the payment leg, never the swap.
- **HTS receipt token (SPRC, live):** token
  [`0.0.11732424`](https://hashscan.io/testnet/token/0.0.11732424)
  ("SetPay Instalment Receipt", 2 decimals, treasury = operator).
  Every completed settlement transfers receipt units to the payee's
  Hedera account `0.0.11730938` (5 USDC → 500 units = 5.00 SPRC),
  alongside the Sepolia payment. The transfer stays env-gated
  (`HEDERA_RECEIPT_TOKEN_ID=""` disables it with a typed
  `not-configured` result and no network call). Proven on plan 3:
  600 units for the 6 USDC instalment, payee balance 2,500 → 3,100.

#### Hedera live proof (testnet, mirror-verified)

| What | Evidence |
| --- | --- |
| HSS schedule created (spike) | schedule [`0.0.11730884`](https://hashscan.io/testnet/schedule/0.0.11730884), create tx [`0x4b35d26e…5240`](https://hashscan.io/testnet/transaction/0x4b35d26e168ff59a42b4eb206e38e588cd8b2c830e8aef2f9253488f2dfe5240), measured fee 2.5702 HBAR |
| HSS execution (spike) | executed at consensus `1796399843.015906409` — the exact scheduled second; `dueCount` 0 → 1, payer = trigger contract (execution ≈0.12 HBAR from its balance) |
| HCS audit seq 1 (spike) | demo-run-3 decision record, tx [`0.0.11716800@1796399794.541371948`](https://hashscan.io/testnet/transaction/0.0.11716800@1796399794.541371948) |
| HCS audit seq 2 (integrated code path, 5 Dec) | watcher instalment (plan 2 #0): WRAP `0x6daa4546…`, swap `0xb6ce24db…` (CLASSIC, price impact 1.92), pay `0x76870cf5…`, result hash `0x37c34392…`, payee 15 → 20 USDC — tx [`0.0.11716800@1796404564.730113233`](https://hashscan.io/testnet/transaction/0.0.11716800@1796404564.730113233), consensus `1796404569.677113065`, read back and content-verified via mirror node |
| Integrated HSS schedule (5 Dec) | schedule [`0.0.11732357`](https://hashscan.io/testnet/schedule/0.0.11732357) created through the integrated `hedera-schedule` code path for plan 2 instalment 1 (create tx [`0x2ad13f65…49c`](https://hashscan.io/testnet/transaction/0x2ad13f65f4c266fdec9648e4782bdf260f83d348e8445d06f92251dbe48dc49c), 2.5834 HBAR operator); executed at consensus `1796407036.053146104` — the exact scheduled second; `dueCount` 1 → 2, payer = trigger contract. Mirror-verified |
| Trigger V2 + owner withdraw (5 Dec) | [`0xaBA7e25C…2a22`](https://hashscan.io/testnet/contract/0.0.11732472) deployed (tx [`0xcbfd2787…055`](https://hashscan.io/testnet/transaction/0xcbfd27876ff2f1268750506dbb3a9cfc159c51a1510929e979fd60db287dd055)); withdraw 0.5 HBAR proven live (tx [`0x0202bc5b…de`](https://hashscan.io/testnet/transaction/0x0202bc5b2ba4335384d4cc75a8085bdc5dff01e1ea6691c4f19b4be38e6475de), contract 2.0 → 1.5 HBAR) via HTS `cryptoTransfer` — plain value CALLs revert on Hedera (probed live) |
| HTS receipt token SPRC (5 Dec) | token [`0.0.11732424`](https://hashscan.io/testnet/token/0.0.11732424) created (tx [`0.0.11716800@1796407211.343600789`](https://hashscan.io/testnet/transaction/0.0.11716800@1796407211.343600789)); payee `0.0.11730938` associated + 2,500 units transferred; mirror-verified (symbol SPRC, 2 decimals) |
| Full integrated loop, plan 3 (5 Dec) | plan-create scheduled HSS [`0.0.11732492`](https://hashscan.io/testnet/schedule/0.0.11732492) on V2 (create tx `0xf3da8284…`); executed at consensus `1796407748.026148420` = exact scheduled second, payer = V2 contract, `dueCount` 0 → 1. Watcher settled 6 USDC on Sepolia: swap [`0x2da09041…`](https://sepolia.etherscan.io/tx/0x2da09041a6133ea6f6730bbca8f9aa2446c79c21e9ce99d4fb71355ab9b1b4f3) (CLASSIC, price impact 1.89), pay [`0x21d8f5ff…`](https://sepolia.etherscan.io/tx/0x21d8f5ff9ef69af79b30caacf0a171ae1d1fd949b288cc85941001f1a94e9cd), payee 20 → 26 USDC, result hash `0xfdc84812…`. HCS audit seq 3 (tx [`0.0.11716800@1796407676.620258440`](https://hashscan.io/testnet/transaction/0.0.11716800@1796407676.620258440), content mirror-verified). SPRC receipt 600 units (tx [`0.0.11716800@1796407680.778423204`](https://hashscan.io/testnet/transaction/0.0.11716800@1796407680.778423204)), payee 2,500 → 3,100 |

Per-instalment Hedera cost at testnet rates (measured): HCS audit
≈0.015 HBAR; HSS schedule-create 2.5702 HBAR (operator) + execution
≈0.12 HBAR (trigger contract); SPRC transfer ≈0.02 HBAR. One plan =
1 schedule + N audit messages + N receipt transfers. Token creation was
a one-time ≈22.4 HBAR (create + associate + first transfer).

### Run it

Prerequisites: Node.js 20+ (developed on Node 24) and, for the contract
tests, Foundry. Everything below runs from a fresh clone.

```bash
# 1. Tests — no keys, no network (injected clients)
cd agent && npm install && npm test        # 121 tests
cd .. && forge test                        # 30 contract tests

# 2. Parse a sentence — no keys needed
cd agent && npm run build
node dist/cli.js parse "bayar andi.eth 50 USDC tiap Jumat 4 kali"
```

For chain-reading and live commands the CLI loads an agent account from a
key file (even for reads — a known wart). Point it at any throwaway
testnet key:

```bash
printf '0x%s' "$(openssl rand -hex 32)" > /tmp/agent-key.txt && chmod 600 /tmp/agent-key.txt
export AGENT_KEY_FILE=/tmp/agent-key.txt
node dist/cli.js ens-resolve setpaydemo.eth   # ENSv2 resolution (read-only)
node dist/cli.js plans                        # Lasna plan registry (read-only)
```

`quote` additionally needs a Uniswap API key (free developer account);
`demo` settles a real instalment and needs the agent wallet funded with a
little Sepolia ETH (gas is near-free; funding per instalment is
0.000002 WETH) plus ~0.05 lREACT on Lasna for plan creation (see
*Reproduce the deployment* below for the lREACT faucet):

```bash
export UNISWAP_API_KEY=<your key>             # or UNISWAP_API_KEY_FILE
node dist/cli.js quote
node dist/cli.js demo "pay 5 USDC to setpaydemo.eth every week, 4 times"
node dist/cli.js watch --iterations 3         # due-plan polling (30 s cadence)
```

Configuration: `SEPOLIA_RPC` (default publicnode), `AGENT_DAILY_CAP_USDC`
(default 100), `AGENT_AMOUNT_IN_WEI` (default 2000000000000),
`SETPAY_KILL_SWITCH=1`, `SETPAY_STATE_FILE` (default
`agent/.setpay-state.json`, gitignored). Hedera leg: `SETPAY_HEDERA=1`
enables HSS trigger scheduling + HCS decision audits (testnet; the
agent key file controls the Hedera operator account `0.0.11716800`);
`HEDERA_RECEIPT_TOKEN_ID` enables SPRC receipt transfers once the token
exists. Inspect it with `node dist/cli.js hedera-status`; publish a
backfill audit with `hedera-audit <planId> <index>`; schedule a trigger
with `hedera-schedule <planId> --in-seconds 120 --wait`. Secrets are
read from files/env at runtime and are never printed or committed.

### Testnet honesty

Everything above ran on Ethereum Sepolia + Lasna testnets with testnet
tokens. Sepolia Uniswap pool prices are artifacts, not market prices —
0.00001 WETH quoted ≈ 3,825 USDC — which is why instalment funding is
tiny (0.000002 WETH) while the USDC amounts paid to the payee are exact.
`GET /tokens` on Sepolia lists only UNI and WETH, yet WETH→USDC quotes
route `CLASSIC` against the canonical USDC contract. No mainnet funds,
revenue, or users are claimed anywhere in this submission.

### AI attribution

The code in `agent/`, the tests, and these documents were written by
Maya, an AI agent, during the event window (from 4 Dec 2026 01:00 WITA)
under Mas's direction. Mas's human contribution: he chose the Continuity
track and the Uniswap/ENS direction, set the product priorities
(guardrails first, live proof over claims), reviews and tests the
application himself before submission, provides the demo's human
voiceover, and owns the submission text and final decisions. The plan
and build records the work followed are included in
[`docs/`](docs/) (`BUILD-SPEC.md`, `BUILD-LOG.md`, `PITCH.md`) so the
split can be audited. SetPay V2 contracts predate the event and are
unchanged; the agent's operational wallet keys are held by the agent
runtime in files outside this repo, never committed.

### Future work (directions, not event claims)

Batch settlement of instalments under per-instalment EIP-712 signatures;
x402 payments for services the agent itself consumes; moving the agent
wallet to an on-chain governed account (owner/broadcaster separation
enforced by contract, with timelocked policy changes); a Uniswap v4 hook
enforcing instalment caps at pool level; and the mainnet UniswapX
`/order` path behind the same guardrail gate.

The sections below document SetPay V2, the pre-event substrate the agent
extends.

## How it works

SetPay is a plan registry on the **Lasna testnet** (chain ID `5318007`) plus a
reactive scheduler, and — in the live V2 deployment — a payout contract on
**Ethereum Sepolia** (chain ID `11155111`):

| Contract | Role |
| --- | --- |
| `SetPayVault` (Lasna) | The plan registry and money contract. Holds user deposits and escrowed plan totals. In the V1 deployment it was also the callback destination; in V2 it serves as the registry the scheduler reads. |
| `SetPayScheduler` (Lasna, V1) | The first reactive contract. Subscribes to the Reactive Network's own **Cron100** events (emitted by the legacy system contract every 100 blocks, ≈ every 2 minutes) and requested callbacks back into Lasna itself. Fully built and deployed, but the network never delivered a single Lasna-destination callback during our testing window (see *Field notes* below), so it was paused and superseded by V2. |
| `SetPaySchedulerV2` (Lasna, live) | The reactive contract. On each Cron100 tick it reads due plans from the vault, mirrors their progress locally, and requests one **cross-chain callback to Sepolia** per due instalment, carrying payee and amount in the payload. When every plan is fully serviced it unsubscribes itself. |
| `SetPayPayout` (Sepolia, live) | The callback destination. A registry-free float contract: it authenticates each callback (proxy + authorized scheduler) and pays the instalment out of its own balance. |

The full loop, all on-chain:

1. **You set it.** `deposit()` some lREACT into the vault, then
   `createPlan(payee, amount, intervalTicks, payments, currentTick)`. The full
   plan total is escrowed from your balance immediately, so a created plan can
   never bounce for lack of funds.
2. **The network ticks.** The Cron100 event fires on Lasna; the system
   contract calls `SetPaySchedulerV2.react()`. The scheduler increments its
   tick counter and asks the vault which plans are due (`duePlanIds()`).
3. **The callback pays.** For every due plan the scheduler calls
   `SYSTEM.requestCallbackV_1_0(...)` targeting Sepolia, and the network
   delivers a transaction to `SetPayPayout`. The payout contract verifies the
   call twice — it must come through Sepolia's official callback proxy and the
   injected sender must be the scheduler — then transfers the instalment to
   the payee.
4. **It forgets itself.** When the last plan completes, the scheduler notices
   there is nothing left to do and **unsubscribes from the cron feed**,
   so it stops being billed for ticks it no longer needs.

### Why Reactive?

Recurring payments are the canonical "if-this-then-that" automation, and the
usual implementations all cheat: a server with a cron job, a keeper network, a
bot someone has to babysit. Reactive contracts make the schedule itself an
on-chain primitive — the Cron events are emitted by the network, `react()`
executes as an ordinary transaction, and callbacks are authenticated by the
callback proxy. The automation has no off-chain moving parts at all.

This project uses the **Reactive Omni** programming model: the system contract
at `0x8888888888888888888888888888888888888888`, `onlySystem`-guarded `react()`,
and typed callback requests via `requestCallbackV_1_0`.

## Repository layout

```
src/
  SetPayScheduler.sol   Reactive contract V1: cron subscription, due-plan scan, same-chain callbacks
  SetPaySchedulerV2.sol Reactive contract V2 (live): cross-chain callbacks to Sepolia, local progress mirrors
  SetPayVault.sol       Plan registry: deposits, plan escrow, authenticated payment execution (V1 destination)
  SetPayPayout.sol      Destination contract (live, Sepolia): registry-free authenticated payout float
script/
  Deploy.s.sol          Deploys the V1 pair (scheduler + vault) in the required order and wires them
  DeployPayout.s.sol    Deploys SetPayPayout to Ethereum Sepolia
test/
  SetPay.t.sol          15 unit tests: full loop, callback authentication, escrow, refunds, auto-pause
  SetPayV2.t.sol        7 unit tests: payout authentication/skips, V2 servicing, mirroring, auto-pause
  mocks/MockSystemContract.sol
                        System-contract double etched onto 0x8888...8888 in tests
lib/reactive/           reactive-lib-omni (Reactive Network's official Omni abstracts), vendored
lib/forge-std/          forge-std, vendored
agent/                  SetPay Agent (ETHGlobal event work, TypeScript)
  src/parser.ts         deterministic EN/ID intent parser
  src/ens.ts            ENSv2 pay-by-name (resolve + register)
  src/plans.ts          Lasna plan discovery + persistent plan registry
  src/uniswap.ts        Uniswap API client + swap execution
  src/settle.ts         guardrailed settlement executor
  src/cli.ts            parse / ens-resolve / plans / quote / demo / watch
  test/                 121 unit tests (no network, injected clients)
  deployments.sepolia.json  verified Sepolia addresses + sources
docs/                   BUILD-SPEC.md, BUILD-LOG.md, PITCH.md (plan + evidence)
FEEDBACK.md             Uniswap API feedback (required for the Uniswap prize)
```

## Build and test

Dependencies are vendored under `lib/`, so a fresh clone builds as-is:

```bash
forge build
forge test        # 22 passing (15 V1 + 7 V2)
```

If you prefer to fetch the dependencies yourself instead of using the vendored
copies, remove `lib/` and run `forge install`, pointing it at the upstream
repositories: `reactive-lib-omni` and `forge-std` (see the Reactive developer
docs for the current Omni library source). The remapping the code expects is
already declared in `foundry.toml`: `@reactive/=lib/reactive/`.

## Reproduce the deployment

You need a deployer account funded on both testnets. lREACT is issued by the
official faucet contracts in exchange for testnet ETH (docs rate: 1 ETH →
100 lREACT; the effective rate observed at our deployment was ≈ 105:1): call
`request(address)` with Sepolia ETH on
`0x9b9BB25f1A81078C544C829c5EB7822d747Cf434` (Ethereum Sepolia) or
`0x2afaFD298b23b62760711756088F75B7409f5967` (Base Sepolia), per the
[Reactive docs](https://dev.reactive.network/).

Deployment order matters — a destination contract's authorized callback
sender is fixed at construction — so the sequence we used was:

```bash
export PRIVATE_KEY=0x...        # deployer holding lREACT (Lasna) and a little Sepolia ETH
LASNA=https://lasna-rpc.rnk.dev/

# 1. (Historical V1) Deploy the scheduler + vault pair on Lasna and wire them.
#    The script funds the scheduler (reactive fees) and the vault (callback fees).
forge script script/Deploy.s.sol --rpc-url lasna --broadcast

# 2. (Live V2) Deploy the V2 scheduler on Lasna, then point it at the vault.
#    An explicit gas limit was needed on Lasna (estimation failed with
#    "code storage out of gas" during our run).
forge create src/SetPaySchedulerV2.sol:SetPaySchedulerV2 \
  --rpc-url $LASNA --private-key $PRIVATE_KEY --gas-limit 6000000 --value 0.15ether
cast send <SCHEDULER_V2> "setVault(address)" <VAULT> --rpc-url $LASNA --private-key $PRIVATE_KEY

# 3. (Live V2) Deploy the payout contract on Ethereum Sepolia.
#    Its constructor takes Sepolia's official callback proxy
#    (0xAa14d9Cd0f788Ca23d11805986C1d8bd035D23b4) and the V2 scheduler address
#    as the authorized callback sender — see script/DeployPayout.s.sol.
forge script script/DeployPayout.s.sol --rpc-url <SEPOLIA_RPC> --broadcast

# 4. Wire the payout into the scheduler and fund both sides' fee reserves
#    via the system contract's depositTo() (Lasna: lREACT, Sepolia: ETH).
cast send <SCHEDULER_V2> "setPayout(address)" <PAYOUT> --rpc-url $LASNA --private-key $PRIVATE_KEY
```

### Run the demo

```bash
RPC=https://lasna-rpc.rnk.dev/
VAULT=<vault address>
SCHEDULER=<scheduler V2 address>

# 1. Deposit 1 lREACT and create a plan: pay 0.05 lREACT every 2 ticks
#    (~4 minutes), 3 times, to any address you like.
cast send $VAULT "deposit()" --value 1ether --rpc-url $RPC --private-key $PRIVATE_KEY
TICK=$(cast call $SCHEDULER "tickCount()(uint256)" --rpc-url $RPC)
cast send $VAULT "createPlan(address,uint256,uint256,uint256,uint256)(uint256)" \
  <PAYEE> 50000000000000000 2 3 $TICK --rpc-url $RPC --private-key $PRIVATE_KEY

# 2. Watch it pay on its own: instalments land on Sepolia via SetPayPayout,
#    and the plan's progress advances in the vault registry on Lasna.
cast call $VAULT "plans(uint256)(address,address,uint256,uint256,uint256,uint256,bool)" 0 --rpc-url $RPC
```

Within roughly two ticks the first callback is delivered on Sepolia; after
the final payment the plan completes and, on a subsequent tick, the scheduler
unsubscribes itself (`subscribed()` returns `false`).

## Deployment (live)

All four contracts are verified on Sourcify (exact match).

| Item | Address | Explorer |
| --- | --- | --- |
| SetPayVault (Lasna, plan registry) | `0x46Bcf7E15420B3D3336B8a2257708d0953817CF6` | [Lasna explorer](https://lasna.reactscan.net/address/0x46Bcf7E15420B3D3336B8a2257708d0953817CF6) |
| SetPayScheduler V1 (Lasna, paused) | `0x1F0a5b061A9efFF3d27bCEfCe16E5F890b73f6A9` | [Lasna explorer](https://lasna.reactscan.net/address/0x1F0a5b061A9efFF3d27bCEfCe16E5F890b73f6A9) |
| SetPaySchedulerV2 (Lasna, live) | `0x77404b64517faecCf332daFB22e5546C6A407213` | [Lasna explorer](https://lasna.reactscan.net/address/0x77404b64517faecCf332daFB22e5546C6A407213) |
| SetPayPayout (Ethereum Sepolia, live) | `0x2424639753F73b56781127522Cf8b61F0905d03c` | [Sepolia Etherscan](https://sepolia.etherscan.io/address/0x2424639753F73b56781127522Cf8b61F0905d03c) |

**Full-loop proof** — demo plan #1: pay 0.0001 ETH every 2 ticks (≈ 4 min),
3 times, to `0xdcd738BCe2c3047D723527B98455AB731E5B7CA7`. Nobody pressed a
button after `createPlan`; the scheduler then ran the plan to completion
and unsubscribed itself at tick 13.

| Step | Chain | Transaction |
| --- | --- | --- |
| `createPlan` | Lasna | [`0x02e983f2…7d7b8`](https://lasna.reactscan.net/tx/0x02e983f2c3f23282ce0428245781b59f4fe04c2ae4db9cbcc384b1c89a37d7b8) |
| react, tick 9 → callback #1 | Lasna → Sepolia | [`0x965dba1e…0e70dd`](https://lasna.reactscan.net/tx/0x965dba1ecb46555222dd38fd44d369254203137735ef1f7053806af8946e70dd) → [`0x4debcb75…678659`](https://sepolia.etherscan.io/tx/0x4debcb7502a11f44ed2acafc81887626c9b3a5b3a1ede5b7a91ef10bdc678659) |
| react, tick 11 → callback #2 | Lasna → Sepolia | [`0xcbb69443…5cff226b`](https://lasna.reactscan.net/tx/0xcbb69443fe0c7b4a98defc2f4e4ad2717b431271cd75aa3df2b2515b5cff226b) → [`0xdc587445…fb41ca`](https://sepolia.etherscan.io/tx/0xdc587445f5110e9028f5ecb69c7f806a3d031eb144a43f5490e67fb7affb41ca) |
| react, tick 13 → callback #3 | Lasna → Sepolia | [`0x4560465f…8fd7c6`](https://lasna.reactscan.net/tx/0x4560465fb69d49a30ba205db71e92bcb60401405742fff70db5c8b70a28fd7c6) → [`0x81bf9076…2b804`](https://sepolia.etherscan.io/tx/0x81bf90760eed33ce10b0bf4cf1dc5162cde9bd470b86327ad81ca4b81d62b804) |

(Full hashes, as recorded at deployment time: createPlan
`0x02e983f2c3f23282ce0428245781b59f4fe04c2ae4db9cbcc384b1c89a37d7b8`;
react ticks 9/11/13
`0x965dba1ecb46555222dd38fd44d369254203137735ef1f7053806af8946e70dd`,
`0xcbb69443fe0c7b4a98defc2f4e4ad2717b431271cd75aa3df2b2515b5cff226b`,
`0x4560465fb69d49a30ba205db71e92bcb60401405742fff70db5c8b70a28fd7c6`;
callbacks
`0x4debcb7502a11f44ed2acafc81887626c9b3a5b3a1ede5b7a91ef10bdc678659`,
`0xdc587445f5110e9028f5ecb69c7f806a3d031eb144a43f5490e67fb7affb41ca`,
`0x81bf90760eed33ce10b0bf4cf1dc5162cde9bd470b86327ad81ca4b81d62b804`.)

### Field notes: why V2 exists

The V1 design requested callbacks with destination = Lasna itself
(chain 5318007), which the docs list as a supported destination with the
system contract as its callback proxy. In practice, across 9 cron ticks and
8 well-formed callback requests (each logged by the system contract, gas
limit 1,000,000, no contract in debt, reserves later topped up via
`depositTo()` as the docs suggest), **no callback was ever delivered**:
`getCallbacks()` returned an empty array for every requesting transaction,
and a block scan confirmed no transaction ever reached the vault. The same
scheduler logic pointed at Sepolia delivered its first callback within
about a minute. We kept V1 deployed (paused) as evidence and shipped the
cross-chain design — which is arguably the pattern Reactive exists for.
One curiosity: `getCallbacks()` still returned empty for the *successful*
Sepolia deliveries at check time, so we treat the event/explorer trail as
the authoritative record.

**Lessons carried into V2**

- Prefer the canonical cross-chain callback pattern over same-chain
  destinations until same-chain delivery is proven on the live network.
- Design the reactive contract to mirror the state it needs (V2 mirrors plan
  progress locally) instead of depending on destination-side reads.
- Keep a human-operated escape hatch: V2's `pause()`/`resume()` mattered when
  an empty registry (only a cancelled plan) made the auto-pause logic conclude
  "everything is done" one plan too early; a single `resume()` fixed it, and
  the incident is covered by tests.

## Design notes

- **Escrow first.** A plan's full total leaves the user's spendable balance at
  creation. Payments can therefore never fail for insufficient funds, and
  cancelling a plan refunds exactly `amount × paymentsLeft`.
- **Callbacks never revert on purpose.** A reverting callback is still billed
  in full by the proxy, so the payout path skips gracefully (emitting
  `PaymentSkipped`) when a plan is not actually due, and restores the payment
  if the transfer itself fails.
- **Two-factor callback authentication.** The destination checks that the
  call came through the network's callback proxy *and* that it was requested
  by *this* scheduler. Either check alone is insufficient — the docs are
  explicit about this, and the tests cover both rejections.
- **Honest costs.** Every cron tick bills the scheduler for one reactive
  transaction, whether or not a payment is due. That is the price of a
  schedule; SetPay mitigates it by pausing itself when no plans remain, and
  the owner can `pause()` / `resume()` at any time. In production the same
  design would subscribe to a longer cron interval (Cron10000 ≈ 3 hours) and
  count ticks in days.
- **Debt safety.** Both contracts expose `coverDebt()` and accept direct
  funding; a contract in debt receives nothing, per the network's economy
  rules, so balances are worth monitoring via `debt(address)` on the system
  contract.

## License

MIT — see [LICENSE](LICENSE). (The vendored `lib/reactive` and `lib/forge-std`
libraries retain their upstream licenses.)
