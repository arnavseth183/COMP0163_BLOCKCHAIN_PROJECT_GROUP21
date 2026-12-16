# TRUST-INVOICE — Architecture

## System diagram

```
                        ┌─────────────────────────────────────────────┐
                        │            USERS (browser)                  │
                        │   issuer · debtor · investor · verifier UI  │
                        └──────────────────┬──────────────────────────┘
                                           │ HTTPS
                        ┌──────────────────▼──────────────────────────┐
                        │   Express orchestration (server.js)         │
                        │   auth · sessions · wallets.js (encrypted)  │
                        │   trustinvoice.js · contracts.js            │
                        └───────┬───────────────────────┬─────────────┘
                                │                       │
              ┌─────────────────▼──────────┐   ┌────────▼──────────────┐
              │   TRUST-INVOICE suite      │   │   Legacy gateway      │
              │   (contracts/trustinvoice) │   │   PaymentGateway.sol  │
              │                            │   │   + splitter/vault/   │
              │  InvoiceRegistry ───────────┼──►│   milestone/recurring │
              │    ▲ modules only           │   │   + GatewayToken      │
              │    │                        │   └───────────────────────┘
              │  FundingEscrow ──┐          │
              │  RepaymentManager│          │        ┌────────────────┐
              │  DisputeManager  │          │        │  DAML ledger   │
              │  VerifierStake   │          │        │  (business     │
              │  GovExecutor ◄───┼──TimelockController                │
              │    ▲ TIG votes   │          │        │   workflows,   │
              │    │             │          │        │   daml test ✓) │
              │  TrustInvoiceGov │          │        └────────────────┘
              │  (OZ Governor)   │          │
              │  InvoiceParticipationToken │                          │
              │    (ERC-1155)    │          │
              └────────┬─────────┘          │
                       │ ERC-20 (TI-USDC)   │
              ┌────────▼─────────────────────────────────────────────┐
              │              EVM LEDGER (Hardhat / Sepolia)          │
              │   real blocks · receipts · events · /verify ·/explorer│
              └──────────────────────────────────────────────────────┘
```

## Contract interaction flow

```
Issuer                Debtor              Verifier        Investors        Arbitrator        Governance
  │                     │                   │                │                │                 │
  ├─register(ref,…)────►│                   │                │                │                 │
  ├─confirmByIssuer────►│                   │                │                │                 │
  │                     ├─acknowledgeByDebtor                │                │                 │
  │                     │                   ├─verify────────►│                │                 │
  │                     │                   │  (all 3 attest)│                │                 │
  ├─startFundraising───►│ (permissionless)  │                │                │                 │
  │                     │                   │                ├─contribute()──►│                 │
  │                     │                   │                │  (allowlisted) │                 │
  │                     │                   │                │  …until target │                 │
  │                     │                   │                │   = atomic:    │                 │
  │                     │                   │                │  release→issuer│                 │
  │                     │                   │                │  fee→treasury  │                 │
  │                     │                   │                │  mint ERC-1155 │                 │
  │                     │                   │                │  lock transfers│                 │
  │                     │                   │                │                │                 │
  │                     ├─repay(faceValue)──►│                │                │                 │
  │                     │                   │                ├─claim()───────►│ pro-rata pull   │
  │                     │                   │                │                │                 │
  │                     │                   │                │  raiseDispute()│                 │
  │                     │                   │                │       or debtor│                 │
  │                     │                   │                │                ├─resolveDispute─►│
  │                     │                   │                │                │  resume/refund/ │
  │                     │                   │                │                │  partial       │
  │                     │                   │                │                │                 │
  │                     │                   │                │                │  propose→vote──►│
  │                     │                   │                │                │  →timelock→exec │
```

## Trust boundaries

- **Registry trusts modules** — FundingEscrow/RepaymentManager/DisputeManager are
  whitelisted (`isModule`) and may only drive *their* transitions; they cannot
  create or alter invoices.
- **Modules trust registry state** — all economic parameters are snapshotted at
  registration; nothing governance does is retroactive.
- **Verifier is trusted-but-staked** — must hold ≥ minimum TI-USDC (verify() enforces); arbitrator can slash on false attestation; dual-attestation + dispute path remain.
- **Arbitrator is trusted but scoped** — can only resolve disputes on enumerated
  outcomes; cannot touch funds directly or confiscate investor contributions.
- **Off-chain evidence** — only keccak256 hashes on-chain; authenticity of
  documents is an institutional problem, explicitly out of contract scope.
