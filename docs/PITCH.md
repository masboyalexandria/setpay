# PITCH — SetPay Agent (ETHGlobal Agentic Markets, Round-2 live judging)

**When:** Tuesday 8 Dec 2026, 01:00–03:00 WITA, live Zoom — only if SetPay
Agent passes Round 1. **Length:** 3 minutes. **Presenter:** Mas, screen-sharing
a terminal plus pre-opened explorer tabs.

**Catatan untuk Mas (singkat):** baca pelan-pelan, kalimatnya memang dibuat
pendek. 30 detik pertama isinya demo langsung — jangan mulai dengan
penjelasan. Kalau transaksi live lambat, pindah ke tab explorer yang sudah
dibuka (daftarnya di bawah) dan lanjutkan naskah dari bagian [1:00]. Harga
testnet yang aneh cukup dijelaskan satu kali, tanpa minta maaf.

**Before the call, pre-open these tabs:**
1. Terminal in `agent/` with `AGENT_KEY_FILE` and `UNISWAP_API_KEY` exported,
   agent wallet funded (Sepolia ETH + lREACT), `npm run build` already done.
2. Instalment swap #3: https://sepolia.etherscan.io/tx/0xd127b64096008682170a4d32438f0e286db2227894a88794f2967841c2d4cb90
3. Payment #3: https://sepolia.etherscan.io/tx/0x2bf955381f7a825c4f27051a85760382d223f2b2ec654592dac283f9e70303e5
4. ENSv2 registration: https://sepolia.etherscan.io/tx/0xccaa7329c3bd260270715dcf7a40a83de9b30e38bad38ab1423b4b6c20a8fce1
5. Repo README "Audit in one click" table.

**Updated 5 Dec (wiring landed):**
- Watcher status: the watcher now triggers settlement automatically —
  proven live 5 Dec (plan 2 instalment 0 settled autonomously through
  the executor; payee 15 → 20 USDC, no double-pay on the next poll).
- Hedera: spike produced on-chain proof — in [2:40–3:00] name the HSS
  schedule `0.0.11730884` (executed at the exact scheduled second) and
  the HCS audit message (topic `0.0.11730908`, sequence 1); add the HTS
  receipt token only once the faucet top-up lands and leg3b has run.

---

## The 3-minute script

### [0:00–0:30] The core interaction, live — no introduction first

*On screen: terminal. Type the sentence, show the parsed plan and the
guardrail confirmation, run one instalment, let the swap tx and payment tx
print.*

> "This is SetPay Agent. I type one sentence: *pay 5 USDC to
> setpaydemo.eth every week, 4 times.* The agent shows me the plan and the
> spending limits before anything moves. Now it settles the instalment:
> it quotes on Uniswap, swaps, and pays. Swap transaction. Payment
> transaction. The payee just received 5 USDC. That is the whole product:
> a sentence becomes a guarded subscription."

### [0:30–1:00] The problem, and old vs new

> "Subscriptions fail because someone must remember to pay, every time.
> An AI agent can remember — but an agent with a wallet can also
> overspend. SetPay Agent solves both. SetPay V2, our on-chain recurring
> payment system live since November, is the substrate. Everything you
> just saw — the sentence parser, the ENS name payment, the Uniswap
> settlement, the guardrails — is new, built in this event."

### [1:00–1:40] Guardrails — the headline

*On screen: the structured rejection log line from a real refused
instalment (daily-cap refusal recorded during the build).*

> "The guardrails are the product. The subscriber approves a ceiling:
> amount times number of payments. The agent can only pay due instalments
> inside that ceiling — per-instalment cap, per-plan cap, daily cap,
> payee and router allowlists, and a kill switch. Here is a real
> refusal: an instalment that would break the daily cap was rejected and
> logged, not paid. Before signing, the agent also asserts the quote:
> routing, price impact, and that the Permit2 amount never exceeds the
> instalment ceiling."

### [1:40–2:10] How settlement works

> "Settlement uses the Uniswap API: check approval, quote, Permit2
> signature, swap. The signature approves the ceiling; the agent's
> broadcast is the execution — two actions, two authorities. The payee
> is an ENSv2 name, `setpaydemo.eth`, registered and resolving on
> Sepolia. In this build we executed five live API swaps and three full
> instalments. The payee went from zero to fifteen USDC."

### [2:10–2:40] Safety when things go wrong

> "If a payment outcome is ambiguous, the agent reconciles before it
> retries — it checks the receipt and the payee's balance first. A failed
> payment retries only the payment, never the swap. A completed
> instalment can never pay twice. And the ENS name is re-resolved at
> payment time: if it points somewhere new, the agent refuses. Every
> instalment leaves an audit record with a result hash."

### [2:40–3:00] Honest close

> "Everything runs on testnets, and Sepolia pool prices are artifacts —
> that is why funding amounts are tiny while the USDC paid is exact.
> Next steps: fully automatic watching, batch settlement, and the
> mainnet path behind the same guardrails. All transaction hashes are in
> the README, one click each. Thank you — I am happy to answer
> questions."

---

## If the live demo stalls

Do not debug on camera. Switch to the pre-opened explorer tabs, walk the
swap → payment pair from instalment #3, show the ENSv2 registration, then
continue the script from [1:00]. Say once: "The live run is slow; here is
the same flow from the build, on-chain." Judges audit hashes, not theatre.

## Anticipated judge questions

**1. Why do the guardrails matter? Can't the subscriber just trust the agent?**
Trust is exactly what breaks. A parser can misread, a quote can be wrong,
a name can change hands. The caps and allowlists are enforced in the
settlement module, outside the parser, and re-checked against fresh state
right before broadcast and before payment — so even a wrong intent cannot
move money outside the approved ceiling. Every refusal is logged with its
reason.

**2. Why do the testnet prices look absurd (0.00001 WETH ≈ 3,825 USDC)?**
Sepolia pools are seeded test artifacts, not markets. We treat the price
as meaningless: instalment funding is tiny (0.000002 WETH), the USDC paid
to the payee is exact, and the executor asserts the quote's price impact
stays within a bound. We documented this in `FEEDBACK.md` for the Uniswap
team — testnet liquidity guidance is a real gap.

**3. What is old and what is new?**
Old: SetPay V2 — the Lasna vault, the Reactive scheduler, the Sepolia
payout contract — live since 17 November, contracts unchanged. New in
this event: everything in `agent/` — parser, ENSv2 pay-by-name, plan
registry, watcher, guardrailed executor, Uniswap API settlement, 86 unit
tests. The README separates them in a table.

**4. How does the Permit2 ceiling work?**
The subscriber's plan defines a ceiling: amount × payments. Each
instalment's Permit2 signature authorizes at most that instalment's
amount, to the Universal Router only — the executor asserts the spender
and amount before signing. The signature is the approval; the agent's
broadcast is the execution. Nothing can spend beyond the ceiling without
a new approval.

**5. What happens on an ambiguous failure — did the payment land or not?**
Reconcile-before-retry. The executor checks the payment transaction's
receipt, then the payee's balance as evidence. If the payment reverted,
only the payment leg retries — the swap is never repeated, so funds
cannot double-convert. If it landed, the instalment is recorded complete
and any replay is idempotent: it moves no money.

**6. Why a deterministic parser instead of an LLM?**
Money movement needs predictable failure. The parser is rule-based for
English and Indonesian, fully unit-tested, and rejects ambiguity
explicitly instead of guessing. It also holds no keys — intent and
authority are separated by design. An LLM could sit in front later, but
its output would still have to pass the same deterministic gate.

**7. How safe is the agent's key?**
It is a dedicated operational wallet holding only the funds of plans it
serves, with caps bounding the blast radius and a kill switch. It is
never the subscriber's key. The roadmap moves it to an on-chain governed
account so the owner/broadcaster split is enforced by contract, not just
software.

**8. Why not UniswapX?**
UniswapX has no fillers on testnet, so Sepolia quotes route `CLASSIC`.
Our client asserts the routing field and rejects `DUTCH_V2`/`DUTCH_V3`
explicitly rather than attempting an order that cannot fill. The `/order`
path is the documented mainnet route behind the same guardrails.

**9. Does the watcher settle automatically yet?**
Yes — since 5 Dec the watch loop settles due instalments autonomously
through the executor, proven live on Sepolia (plan 2, instalment 0:
WRAP → CLASSIC swap → 5 USDC paid, payee 15 → 20 USDC, result hash
recorded, no double-pay on the next poll). Deduplication is per
planId:index with persisted settlement records, so restarts cannot
double-pay; the kill switch pauses settlement without stopping the
watcher. Honest limits: settlement follows the local registry's
wall-clock schedule (the Lasna tick is observed, not gating), and the
watcher is proven in CLI iterations mode rather than as a supervised
daemon.

**10. What if the ENS name is transferred or re-pointed after approval?**
Resolution is re-checked at settlement time against the approved payee.
If the name resolves to a different address, payment is refused and
logged. The subscriber re-approves explicitly; the agent never follows a
name silently.

**11. What would mainnet need?**
Real liquidity (sane price-impact bounds), the UniswapX `/order` path,
an on-chain governed account for the agent wallet, and batch settlement
to cut per-instalment gas. The guardrail design does not change — it is
the part we would not compromise.

**12. Who pays for this — is there a business?**
The primitive is "approve a ceiling, pay per use" for recurring
payments: subscriptions, rent splits, salary drips, DCA. Revenue models
are a service fee per settled instalment or B2B settlement for platforms
that need agent-safe recurring payments. We claim no revenue today —
testnet only.

## Numbers cheat-sheet (all verified in the build log)

- 3 live instalments settled end-to-end; payee 0 → 5 → 10 → 15 USDC
- 5 Uniswap API executions on Sepolia: 4 `CLASSIC` swaps + 1 `WRAP`
- Latencies: `/check_approval` 142–749 ms · `/quote` 477–1,132 ms ·
  `/swap` ~211 ms
- Tests: 121/121 agent unit tests · 30/30 contract tests
- Instalment funding: 0.000002 WETH (testnet price artifact:
  0.00001 WETH ≈ 3,825 USDC)
- `setpaydemo.eth` registered on ENSv2 Sepolia, resolves to the payee
- Plan #2 created by the agent on Lasna (5 USDC × 4, weekly)
- Daily cap default: 100 USDC (configurable); kill switch via env
