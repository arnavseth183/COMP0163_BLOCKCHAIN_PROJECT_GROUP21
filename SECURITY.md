# Security Assessment — TRUST-INVOICE (v2)

Scope: `contracts/trustinvoice/*.sol` + integration with `GatewayToken`, `MockUSDC`.
Method: manual review + 63-test Hardhat suite (`test/TrustInvoice.test.js` +
`test/TrustInvoice.Adversarial.test.js`), Slither static analysis
(`docs/slither.txt`). This is a prototype assessment, not an audit.

## Architecture v2 changes

- **Governance migrated to the OpenZeppelin stack**: `TrustInvoiceGovernor`
  (GovernorSettings + GovernorCountingSimple + GovernorVotes +
  GovernorVotesQuorumFraction + GovernorTimelockControl) +
  `TimelockController` + `GovernanceExecutor`. The executor is the SOLE
  `GOVERNANCE_ROLE` holder on the registry — the deployer role was revoked
  at deploy time. Arbitrary proposal calldata cannot bypass the executor's
  enumerated `executeAction` chokepoint, and only timelock-scheduled calls
  reach it.
- **VerifierStake**: verifiers must maintain ≥ `minimumStake` TI-USDC or
  `verify()` reverts. The arbitrator (SLASHER_ROLE) can slash on proven
  false attestation; slashed funds go to treasury. This converts verifier
  dishonesty from costless to costly — it does not eliminate trust.
- **Non-custodial mode**: `/protocol` supports MetaMask signing via
  `/api/ti/txdata` (server builds calldata only; keys stay in-browser).
  Custodial mode remains for demo wallets.

## Implemented protections

| Threat | Mitigation |
|---|---|
| Reentrancy | `nonReentrant` on every value-moving entry point (contribute, repay, claim, emergencyRefund, resolveDispute, execute) |
| Duplicate financing | Unique fingerprint `keccak256(issuer,debtor,ref)`; re-registration reverts |
| Missing verification | Financing impossible until issuer confirm + debtor ack + verifier role all present |
| Overfunding / over-contribution | `raised + amount > target` reverts; atomic finalisation at exact target |
| Double claims | Cumulative entitlement model: `payout = entitlement − claimed`; second claim reverts |
| Claims exceeding recovery | Entitlement ∝ `repaid` (actual funds held), never face value |
| Investor fund confiscation | No admin sweep exists; `RefundInvestors` only valid pre-funding; funded invoices can only Resume or PartialRecovery |
| Retroactive term changes | Fee/target/maturity snapshotted into `Invoice` at registration; governance actions are enumerated and cannot touch invoice structs |
| Unauthorised mint/burn | MINTER/BURNER roles held only by FundingEscrow / DisputeManager contracts |
| Token transfer gaming | `transfersLocked` per tokenId after funding closes; only manager mint/burn passes `_update` |
| Dispute abuse | Only stakeholders (issuer/debtor/investor) may raise; only arbitrator resolves; evidence hash required |
| Governance capture | OZ Governor + checkpointed `getPastVotes`; proposal threshold; quorum; timelock; executor chokepoint restricts actions to enumerated set |
| Verifier dishonesty | Staked collateral + slashing on arbiter finding; still a trusted arbitrator (documented) |
| Emergency misuse | Council pause is module-scoped, emits events, unpause is equally privileged and logged |

## Known limitations (honest list)

1. **Verifier + arbitrator remain trusted parties.** VerifierStake makes
   false attestation costly (slashing) but the arbitrator who adjudicates
   disputes is still a permissioned role. A compromised arbitrator could
   slash honestly or resolve disputes wrongly — full mitigation needs a
   decentralised dispute oracle (out of scope, documented).
2. **Debtor default risk is real.** The protocol does not guarantee repayment;
   investors bear credit risk and receive only recovered amounts (by design).
3. **Rounding dust.** `Math.mulDiv` entitlements leave ≤ nInvestors wei per
   invoice unclaimable; intentionally unsweepable (a sweep could not
   distinguish dust from unclaimed entitlements without an investor registry).
4. **Custodial demo keys (mitigated).** `/protocol` now supports MetaMask
   non-custodial signing for all lifecycle + governance-vote actions; the
   custodial path remains for server-managed demo wallets. Server still
   holds relayer/arbitrator keys for verifier ops and dispute resolution —
   production would distribute these roles to independent parties.
5. **Local chain.** Hardhat automine has no reorgs; nonce handling is
   serialised per signer. Behaviour on Sepolia/mainnet (12s blocks, gas) is
   untested in this build.
6. **Governance participation.** OZ Governor requires proposalThreshold
   (1 TIG) and quorum (10% of past supply); voter turnout and TIG
   distribution are out of scope. Snapshot semantics use block-number
   clock (GatewayToken ERC20Votes).
7. **Off-chain evidence.** `docHash`/`evidenceHash` commit to off-chain data;
   the contracts cannot verify document authenticity — only that a hash was
   registered by an authorised party (the core Pang et al. limitation).
8. **Emergency unpause symmetry.** The same council role can pause and unpause;
   a compromised council key is the worst-case scenario. Production would use
   a timelocked unpause or multisig.

## Test evidence

`docs/test-results.txt` — 63 passing / 0 failing (`npx hardhat test`),
including the 20 mandated scenarios, 3 financial invariants, and 7
adversarial/property tests (`test/TrustInvoice.Adversarial.test.js`:
seeded randomized contribution/repayment properties, boundary probing,
refund-recontribute attempts, stake edge cases, role-bypass attempts,
dust-griefing). `docs/gas-report.txt` — measured gas for principal ops.

## Static analysis (Slither 0.11.6)

`docs/slither.txt` — full output. 177 findings, the overwhelming majority in
vendored OpenZeppelin library code (informational/naming/style). Findings
against TRUST-INVOICE source:

- **reentrancy-benign / reentrancy-events** in
  `GovernanceController.execute`, `FundingEscrow.claimExpiryRefund`,
  `DisputeManager.raiseDispute`, `RepaymentManager.declareDefault`,
  `GovernanceController.emergencyPause/Unpause`. Assessment: benign — all are
  `nonReentrant`-guarded and follow checks-effects-interactions; the flagged
  writes occur after trusted internal-contract calls, not after untrusted
  token transfers. No exploitable path identified.
- **incorrect-equality** in `GovernanceController.propose` — strict `== 0`
  comparisons on vote balances. Acceptable: zero-balance check is
  intentionally exact; no partial-credit semantics needed.
- **arbitrary-send-erc20** in `RecurringPayment.charge` — pull-payment
  pattern where the subscriber pre-authorised the spend cap; standard
  direct-debit design, not a vulnerability.
- **unused-return / uninitialized-local** — tuple destructuring of
  `invoiceTerms` that ignores unused fields; cosmetic.
- **shadowing-local** — `InvoiceParticipationToken` constructor arg `uri`
  shadows ERC1155's internal `uri`; harmless in practice.
- Remaining findings (`timestamp`, `pragma`, `naming-convention`,
  `unindexed-event-address`, `cache-array-length`, `low-level-calls`,
  `divide-before-multiply` in OZ `Math.sol`) are style/known-library issues.

No high-severity findings were reported for the trustinvoice suite.
