# SetPay — Set It and Forget It Recurring Payments

**Track: "Set It and Forget It" — Reactive Omni Buildathon**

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
