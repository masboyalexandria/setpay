# Uniswap API feedback — SetPay Agent (ETHGlobal Agentic Markets)

**Project:** SetPay Agent — recurring crypto subscriptions settled in any token via the Uniswap API
**Event:** ETHGlobal Agentic Markets (Continuity track, extending SetPay)
**API used:** Uniswap API v1 (`https://trade-api.gateway.uniswap.org/v1`), Classic AMM routing on Ethereum Sepolia (11155111)

## What we built with the API

SetPay Agent lets a subscriber describe a recurring payment in plain language
("pay 5 USDC to setpaydemo.eth every week, 4 times"), resolves the payee
(including ENSv2 pay-by-name), discovers or creates the matching SetPay plan,
and at every due instalment settles the payment through the Uniswap API: it
checks Permit2 approval (`POST /check_approval`), quotes the subscriber's
funding token against USDC (`POST /quote`), signs the Permit2 typed data when
`permitData` is returned, builds the swap (`POST /swap`), simulates it with
`eth_call`, broadcasts it on Sepolia, and pays the USDC proceeds to the
payee — all under hard spending caps (per-instalment, per-plan, daily,
payee/router allowlists) so no instalment can exceed what the subscriber
approved.

Endpoints exercised live during the build (4 Dec 2026, Sepolia, all with tx
evidence): `GET /tokens`, `POST /check_approval`, `POST /quote` (routings
`CLASSIC` and `WRAP`), `POST /swap`. Router version pinned with
`x-universal-router-version: 2.1.2`; AI-agent attribution sent via the
`X-Agent-Info` header; Permit2 left on. Client types were handwritten from
the live response shapes and cross-checked against the integration guide —
we did not generate them from the OpenAPI spec. For the record, endpoints
we did **not** use: `/order` was never called (UniswapX has no testnet
fillers; our client rejects `DUTCH_V2`/`DUTCH_V3` quotes explicitly on
Sepolia rather than attempting an order), and no other endpoint is claimed
anywhere in this file.

Live Sepolia transactions executed through the API (testnet tokens; the
Sepolia pool price is a testnet artifact — 0.00001 WETH quoted ≈3.8k USDC —
so instalments are tiny by design):

- Spike swap: `0x80abb1298b6e8e709ff8bd55fd686f3594104f710c7f854a0e65e935d7fb2f80`
- WRAP (ETH→WETH) via API: `0x84a66f4d5431697ebc3441d5b3e92512ab4c3f0b933446ba3144f231278befc7`
- Instalment swaps: `0x5e5e7f9814997bc8f5b43fc30576ef739011ab04d03b80f7769298a33e1d2f30`,
  `0x97972bcc1ad74cf807add9b1f9b88cb120422664341c87d35246d3a5fe80f480`,
  `0xd127b64096008682170a4d32438f0e286db2227894a88794f2967841c2d4cb90`
- Final instalment's USDC payment to the ENSv2-resolved payee:
  `0x2bf955381f7a825c4f27051a85760382d223f2b2ec654592dac283f9e70303e5`
  (payee balance 10 → 15 USDC; the three instalments moved it 0 → 5 → 10 →
  15 USDC)

## What worked well

- **Free and self-serve.** The FAQ's "No, the API is free to use" held up: a
  free developer account generates keys without a sales call. Our key was
  created before the build window and worked unchanged throughout.
- **Testnets on the production endpoints.** Sepolia answers on the same host
  as mainnet, so the code path we demoed is the code path that would run in
  production — no environment drift.
- **The documented flow matched reality.** The guide's (and the 3 Dec
  workshop's) `check_approval → quote → Permit2 sign → routing-field branch
  → /swap` flow is exactly what our live Sepolia calls exercised, including
  `CLASSIC` routing with populated `permitData` and `WRAP` routing for
  ETH→WETH.
- **Error codes are actionable.** `errorCode` (`NoRouteFoundError`,
  `QuoteAmountTooLowError`, `UpstreamTimeoutError`) tells you whether to
  change the request or retry it; our client retries only
  `UpstreamTimeoutError` unchanged, per the docs.
- **Quote quality on Sepolia.** Observed latencies: `/check_approval`
  142–749 ms, `/quote` 477–1,132 ms, `/swap` ~211 ms. In the five live
  executions below, each quote passed `eth_call` simulation and broadcast
  without a stale-quote revert; our client additionally refuses to
  broadcast a quote older than 30 seconds (implemented and unit-tested).
  No 429 responses were observed during the build.

## Workshop and onboarding (3 Dec 2026, "How to Navigate the Uniswap Stack")

- **Two pointers we acted on:** the deployments source of truth for contract
  addresses — we cross-checked the Sepolia Universal Router 2.1.2 three
  ways (Supported Chains page, the Permit2 spender inside the live quote's
  `permitData`, and the `to` of the live `/swap` response; all agree:
  `0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3`) and saved the snapshot with
  sources in our repo — and the routing-field branching, which we encoded
  as an explicit assertion (`CLASSIC`/`WRAP`/`UNWRAP` → `/swap`;
  `DUTCH_V2`/`DUTCH_V3` → explicit rejection on testnet).
- **The `x-permit2-enabled` opt-out** is something we first learned from the
  workshop slide. We kept Permit2 on — the signature is part of our
  per-instalment evidence chain — but the option deserves a prominent place
  in the integration guide, not only a slide footnote.
- **The workshop had no testnet guidance.** Sepolia was never mentioned:
  not that UniswapX has no testnet fillers (so testnet quotes are `CLASSIC`
  only), not which testnet pairs actually route. We discovered those
  ourselves: `GET /tokens?chainId=11155111` lists only UNI and WETH, yet a
  WETH→USDC quote succeeds against the canonical Sepolia USDC contract, and
  the testnet pool price is wildly unrealistic, so demo instalments must be
  tiny. A short "building on testnets" section — expected routings per
  testnet, known-good pairs, seeded-liquidity notes — would save every
  hackathon team the same hunt.

## Friction and gaps

- **`permitData` omits `primaryType`.** The returned typed data has
  `domain`, `types` and `values` but no `primaryType`; viem's
  `signTypedData` rejects it (`InvalidPrimaryTypeError`) until you infer
  `PermitSingle` from the `types` keys. Including `primaryType` in the
  response would remove a needless first-integration stumble. (Numeric
  fields also arrive as decimal strings; we convert them to `bigint` before
  signing.)
- **WRAP transactions target the WETH contract, not the router.** Our
  router allowlist initially rejected the API's own WRAP `/swap`
  transaction because its `to` is the WETH contract (a `deposit()` call).
  The behavior is correct, but it is surprising if you allowlist swap
  targets from the routing docs alone; the guide could call it out.
- **Header strictness returns 401, not 400.** A malformed
  `Accept`/`Content-Type` header is indistinguishable from a bad API key in
  the status code alone; we lost time re-checking a valid key during
  preparation. A distinct error code for header validation (or a 400) would
  shorten debugging.
- **No usage dashboard yet.** The FAQ notes metrics/monitoring dashboards
  are not provided "at this time". During a hackathon we wanted a quick
  view of request counts and error breakdown per key; we had to log
  everything client-side.
- **Sepolia liquidity discovery.** There is no endpoint to ask "which pairs
  on this testnet actually have routable liquidity right now"; we discovered
  viable pairs by trial quote. A testnet pair/pool hint (or a
  seeded-liquidity note in the docs) would help hackathon teams pick a demo
  pair that works first try.
- **`priceImpact` semantics on testnet pools.** Our settlement executor
  asserts that a quote's `priceImpact` is present and within a configured
  bound before signing anything. The spike quote reported `priceImpact`
  1.15 against the unrealistic Sepolia pool price (≈3,825 USDC for
  0.00001 WETH). Documenting the field's units and the ranges to expect
  when testnet pool prices are artifacts would help teams set sane bounds
  instead of guessing.

## Requests

1. Include `primaryType` in `permitData` so EIP-712 signers accept it as-is.
2. Document that WRAP/UNWRAP swap transactions target the WETH contract, so
   target allowlists can account for it.
3. A per-key usage view (requests, error codes, rate-limit headroom) in the
   developer dashboard.
4. A distinct validation error for malformed headers, separate from 401
   auth failures.
5. Documented, seeded testnet liquidity (or a "known-good testnet pairs"
   list) so hackathon demos don't start with a `NoRouteFoundError` hunt.
6. A "building on testnets" guide: which routings to expect per testnet
   (e.g. `CLASSIC` only on Sepolia, no UniswapX fillers), how the routing
   field should be branched on in code, and a warning when testnet pool
   prices are not realistic.
7. Surface the `x-permit2-enabled` opt-out and the routing-field branching
   prominently in the integration guide, matching the workshop slide.
8. Document `priceImpact` units and expected ranges, including what values
   look like against thin or seeded testnet pools.

## Numbers from our build

- 5 live Sepolia executions via the API during the event: 4 `CLASSIC`
  WETH→USDC swaps (1 spike + 3 instalments) and 1 `WRAP` ETH→WETH, tx
  hashes above.
- 3 full instalments settled end-to-end (swap → USDC paid to an
  ENSv2-resolved payee), plus the spike swap.
- Rate limits: no 429 responses observed during the build; our usage was
  a handful of calls per instalment, far below the 6 req/s default.
