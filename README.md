# TransactChain — Dual-Ledger Blockchain Payment Gateway

A payment gateway that splits responsibilities across **two real ledgers**,
coordinated by a Node.js orchestration service. **There is no mock/simulated
ledger anywhere in the request path** — if a ledger isn't configured, the
API reports it honestly instead of faking success.

| Layer | Technology | Responsibility |
|---|---|---|
| Settlement | **Solidity** (`contracts/PaymentGateway.sol`) | Token escrow, fee math, dispute arbitration, liveness — real EVM transactions |
| Business workflow | **DAML** (`daml/PaymentGateway/Model.daml`) | Merchant onboarding, KYC, payment agreements, dispute cases, regulator visibility |
| Orchestration | Node.js / Express (`gateway/`, `server.js`) | API, saga coordination, fee quotes, persistence (CouchDB or in-memory fallback for user accounts only) |
| Frontend | EJS + CSS (`views/`, `public/`) | Registration, login (session + bcrypt), dashboard, admin |

## Payment lifecycle (what actually happens on-chain)

```
POST /api/payments
  -> DAML leg: PaymentRequest -> FundAgreement -> PaymentEscrow
  -> EVM leg:  PaymentGateway.createPayment  (real tx, tokens escrowed,
              fee snapshotted, PaymentCreated event emitted)

POST /api/payments/:id/confirm
  -> EVM: confirmDelivery  -> merchant paid net-of-fee, fee -> feeRecipient

POST /api/payments/:id/dispute + /resolve
  -> EVM: raiseDispute (escrow frozen) -> resolveDispute (arbitrator role)
     release | refund | split(bps)

POST /api/payments/:id/expire
  -> EVM: expirePayment — permissionless refund after deadline
```

## Repository layout

```
contracts/           Solidity sources (Hardhat project)
  PaymentGateway.sol Escrow, fees, disputes, roles, pausable, reentrancy-safe
  FeeEngine.sol      Basis-points fee library w/ jurisdiction tiers + discounts
  mocks/MockUSDC.sol Mintable ERC-20 used as the settlement token
test/
  PaymentGateway.test.js    14 contract unit tests (in-process EVM)
  gateway.e2e.test.js       7 service tests against the REAL local node
daml/                DAML business layer
  PaymentGateway/Model.daml       Templates & choices
  PaymentGateway/PaymentFlow.daml Runnable scenarios (`daml test`)
scripts/deploy.js    Deploys contracts AND seeds fee tiers via timelock
gateway/             Node orchestration layer (real adapters only)
  PaymentGatewayService.js        Saga coordinator across both ledgers
  LedgerAdapter.js                Adapter interface
  fees.js                         Off-chain fee quotes mirroring FeeEngine
  adapters/
    SolidityAdapter.js            ethers.js -> live PaymentGateway.sol
    DamlAdapter.js                DAML Ledger API (JSON) client
server.js            Express app: auth, legacy transfer UI, /api/* gateway routes
views/, public/      EJS templates + CSS
```

## Smart-contract security properties

- **Pull-payment escrow** — funds move only via `safeTransferFrom` at funding.
- **Checks-effects-interactions + `nonReentrant`** on every value-moving call.
- **Fee snapshot at funding** — later fee changes can't alter in-flight payments.
- **48h timelock** on fee-parameter changes (propose/apply/cancel).
- **Role separation** — `FEE_MANAGER_ROLE`, `DISPUTE_RESOLVER_ROLE`,
  `COMPLIANCE_ROLE`, `PAUSER_ROLE`, `OPERATOR_ROLE` (delivery attestation).
- **Compliance freeze** — AML holds route through the arbitration path.
- **Liveness** — `expirePayment` is permissionless after the deadline.
- Custom errors, events on every transition, `escrowedBalance` solvency
  tracking, 10% hard fee cap, `Math.mulDiv` precision.

## Running it (real ledgers)

### One command — `npm run dev`

`scripts/start-all.js` bootstraps the whole stack on any machine and is
safe to re-run:

```bash
npm install          # once
npm run dev          # everything: chain + contracts + DAML + app
```

It will: create `.env` from `.env.example` if missing (filling in the
Hardhat dev relayer key and a random session secret), start a Hardhat node
on `:8545`, deploy all contracts and write the addresses into `.env`,
build + start the DAML/Canton sandbox (JSON API `:7575`), allocate the five
workflow parties and write their IDs into `.env`, then start the app on
`:3000`. Already-running services are detected and reused; `Ctrl+C` stops
everything it started.

**Prerequisites**

| Component | Required? | Notes |
|---|---|---|
| Node.js ≥ 20 | yes | `npm install` then `npm run dev` |
| JDK 17+ | only for DAML | `daml` CLI on PATH; without it the app still runs, the workflow ledger reports offline |
| DAML SDK 2.10.6 | only for DAML | https://github.com/digital-asset/daml/releases |
| CouchDB | no | optional persistence; app falls back to in-memory |

### Manual steps (what `npm run dev` does for you)

#### 1. EVM settlement ledger

```bash
npm install
npx hardhat node                       # terminal 1 — local chain :8545
npx hardhat run scripts/deploy.js --network localhost   # terminal 2
cp .env.example .env                   # fill in the printed addresses
npm start                              # terminal 3 — app :3000
```

The deploy script also seeds jurisdiction fee tiers through the contract's
own 48h timelock (warped on the local node). `scripts/deploy.js` prints the
`.env` values to paste.

### 2. DAML business ledger

Requires JDK 17+ and the DAML SDK (`daml-sdk-*-windows.tar.gz` from
https://github.com/digital-asset/daml/releases — verified on SDK 2.10.6).
Then:

```bash
cd daml
daml build                             # compile the model -> .daml/dist/*.dar
daml test                              # run PaymentFlow scenarios (both pass)
daml start --open-browser no --start-navigator false   # live Canton sandbox
```

`daml test` executes both scenarios (`scenario`, `disputeScenario`) on a
real DAML ledger engine — onboarding, fee schedule, payment request,
escrow funding, delivery, payout, dispute and refund are all verified.

`daml start` uploads the DAR to a local Canton sandbox (Ledger API on
`:6865`, JSON API on `:7575`). The sandbox accepts unsigned JWTs, so no
extra auth setup is needed — the adapter mints one from `DAML_LEDGER_ID`
/`DAML_APPLICATION_ID`.

To wire it up (one-time, per sandbox):

```bash
cd daml/PaymentGateway
daml ledger allocate-parties --json-api --host localhost --port 7575 \
  Buyer Merchant GatewayOperator Regulator FeeManager
daml ledger upload-dar --json-api --host localhost --port 7575 \
  .daml/dist/paymentgateway-0.1.0.dar
daml packages list --json-api --host localhost --port 7575   # note package hash
```

Then set `DAML_LEDGER_URL=http://localhost:7575` and the `DAML_*_PARTY`
values printed by `allocate-parties` in `.env`. Verified end-to-end:
payments created via `POST /api/payments` produce real
`PaymentRequest -> PaymentEscrow` contracts on the DAML ledger and a real
on-chain escrow in the same request; delivery, dispute and refund each
exercise choices on both ledgers (see `gateway/adapters/DamlAdapter.js`
for the signatory/multi-party rules). Contract-id linkage is persisted in
`gateway/daml-contracts.json`.

### 3. Using the API

```bash
# ledger health — settlement shows live chain data
curl localhost:3000/api/status

# fee quote (mirrors on-chain FeeEngine)
curl "localhost:3000/api/quote?amount=1000&country=India"

# create a real escrowed payment (merchant must be an EVM address)
curl -X POST localhost:3000/api/payments -H 'content-type: application/json' \
  -d '{"buyer":"customer@demo.com","merchant":"0x70997970C51812dc3A010C7d01b50e0d17dc79C8","amount":1000,"senderCountry":"India"}'

# merchant delivery -> net-of-fee payout on-chain
curl -X POST localhost:3000/api/payments/<id>/confirm

# dispute -> freeze -> arbitrator resolves (release|refund|split)
curl -X POST localhost:3000/api/payments/<id>/dispute -d '{"reason":"..."}' -H 'content-type: application/json'
curl -X POST localhost:3000/api/payments/<id>/resolve -d '{"outcome":"refund"}' -H 'content-type: application/json'

# faucet: sends real MockUSDC from the relayer's holdings
curl -X POST localhost:3000/api/accounts/fund -d '{"address":"0x...","amount":500}' -H 'content-type: application/json'
```

## API reference

| Method | Path | Description |
|---|---|---|
| GET | `/api/status` | Health/config of both ledger legs |
| GET | `/api/quote?amount=&country=` | Fee quote (mirrors FeeEngine) |
| POST | `/api/accounts/fund` | Transfer real test tokens (faucet) |
| POST | `/api/payments` | Create payment on both ledgers |
| GET | `/api/payments` | List persisted payments |
| GET | `/api/payments/:id` | Merged on-chain + workflow view |
| POST | `/api/payments/:id/confirm` | Confirm delivery |
| POST | `/api/payments/:id/dispute` | Raise dispute `{reason}` |
| POST | `/api/payments/:id/resolve` | Resolve `{outcome, splitBps}` |
| POST | `/api/payments/:id/expire` | Permissionless expiry refund |

## Trust model & limitations (honest)

- **Facilitator model**: the relayer key fronts escrowed tokens
  (`RELAYER_PRIVATE_KEY`); the buyer's identity lives in the DAML leg.
  Production should move to buyer-signed txs or ERC-2771 meta-transactions.
- **Saga, not atomic**: the two ledgers aren't one transaction. Per-leg
  status is persisted; failed legs are reported, not hidden.
- **DAML leg verified via `daml test`** (real ledger engine, both
  scenarios pass). The Node `DamlAdapter` targets the Ledger API and is
  functional once `DAML_LEDGER_URL`/`DAML_PARTY` point at an authenticated
  ledger — regenerate bindings via `daml codegen ledger-api` and handle
  Canton JWT auth before production.
- **CouchDB** stores user accounts + payment linkage; if it's offline the
  app falls back to in-memory storage (accounts only — ledgers unaffected).
- `npm audit` flags vulnerabilities in Hardhat's transitive dev deps —
  not in the runtime path, but review before release.
- Secrets: never commit `.env`; rotate `SESSION_SECRET` per environment.

---

# TRUST-INVOICE — Tokenised Invoice Financing Protocol

The coursework deliverable: an eight-contract Solidity protocol that converts
verified SME receivables into fractional ERC-1155 participation instruments,
with OpenZeppelin governance and verifier staking.

## Contracts (`contracts/trustinvoice/`)

| Contract | Role |
|---|---|
| `InvoiceRegistry.sol` | Lifecycle state machine (SUBMITTED→VERIFIED→FUNDRAISING→FUNDED→SETTLED + CANCELLED/EXPIRED/DISPUTED/DEFAULTED), dual-attestation gate, unique `keccak256(issuer,debtor,ref)` fingerprints, optional verifier-stake gate, governance parameter surface |
| `InvoiceParticipationToken.sol` | ERC-1155 participation units — one tokenId per invoice, minted pro-rata at funding, transfers locked after close, manager-only burn |
| `FundingEscrow.sol` | Allowlisted investor contributions, overfund prevention, atomic finalisation (release→issuer, fee→treasury, mint+lock), expiry refunds |
| `RepaymentManager.sol` | Debtor repayment, cumulative pro-rata pull claims (`mulDiv` precision), partial recovery, default declaration after maturity+7d grace |
| `DisputeManager.sol` | Evidence-hash disputes by stakeholders, invoice-scoped suspension, arbitrator-only resolution (Resume / RefundInvestors / PartialRecovery) |
| `VerifierStake.sol` | Skin-in-the-game: verifiers stake TI-USDC (min enforced in `verify()`); arbitrator/governance can slash on false attestation |
| `GovernanceExecutor.sol` | Sole `GOVERNANCE_ROLE` holder — executes only enumerated actions, callable solely by the timelock; council emergency pause |
| `TrustInvoiceGovernor.sol` | OpenZeppelin Governor stack (Settings + CountingSimple + Votes + QuorumFraction + TimelockControl) over TIG; all changes pass `TimelockController` |

## Run it

```bash
npx hardhat node                                                       # EVM ledger
npx hardhat run scripts/deploy.js --network localhost                 # gateway suite
npx hardhat run scripts/deploy-trustinvoice.js --network localhost    # TRUST-INVOICE v2
npx hardhat run scripts/seed-ti-demo.js --network localhost           # bootstrap via governance
npx hardhat test                                                       # 63 tests
node server.js                                                         # app :3000
```

- **Protocol console:** http://localhost:3000/protocol (login required; supports custodial mode AND MetaMask non-custodial signing — "Connect wallet" button)
- **Auto-generated report:** http://localhost:3000/report (COMP0163 sections, live chain data)
- **Block explorer:** http://localhost:3000/explorer · tx receipts: `/verify/:hash`
- **Docs:** `docs/architecture.md` (diagrams + trust boundaries), `SECURITY.md` (threat model + limitations), `docs/test-results.txt` (real test output)

## Demo flow (all real transactions)

1. `/protocol` → register invoice (you = issuer, enter debtor wallet)
2. Issuer confirm → debtor acknowledge (log in as debtor) → verifier approve (relayer service) → start fundraising → open escrow
3. Allowlist investor (`POST /api/ti/allow`, bank role) → faucet TI-USDC (`POST /api/ti/fund`) → contribute to target → atomic funding
4. Debtor repays face value → investors `claim()` pro-rata → invoice SETTLED
5. Disputes freeze only that invoice; arbitrator resolves via enumerated outcomes
6. Governance: OZ propose → TIG vote → queue → timelock → execute (parameter changes only, never retroactive). Verifier stake: `POST /api/ti/stake`

A complete live lifecycle was executed during development: invoice `INV-LIVE-001`,
fingerprint `0x362e84a7…c372` — funded 9,500 → repaid 10,000 → settled → claimed.
