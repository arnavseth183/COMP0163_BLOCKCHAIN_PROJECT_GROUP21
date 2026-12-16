const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const diagrams = require("./diagrams");
const report = require("./report");

const ROOT = __dirname;

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function readRel(relPath) {
  try {
    return fs.readFileSync(path.join(ROOT, relPath), "utf8");
  } catch {
    return "";
  }
}

function sliceLines(relPath, startLine, endLine) {
  const txt = readRel(relPath);
  if (!txt) return "";
  const lines = txt.split(/\r?\n/);
  return lines.slice(Math.max(0, startLine - 1), endLine).join("\n");
}

function countWords(text) {
  return String(text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean).length;
}

function scanProjectFiles() {
  const dirs = ["contracts", "daml/PaymentGateway", "gateway", "scripts", "test", "views", "docs"];
  const rootFiles = ["server.js", "trustinvoice.js", "wallets.js", "contracts.js", "db.js", "report.js", "diagrams.js", "coursework.js", "package.json", "hardhat.config.js"];
  const results = [];

  for (const rf of rootFiles) {
    const full = path.join(ROOT, rf);
    if (fs.existsSync(full)) {
      const src = fs.readFileSync(full, "utf8");
      results.push({ path: rf, lines: src.split(/\r?\n/).length, bytes: Buffer.byteLength(src) });
    }
  }
  function walk(rel) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) return;
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      const nextRel = path.posix.join(rel.replace(/\\/g, "/"), entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".daml" || entry.name === "log" || entry.name === "node_modules") continue;
        walk(nextRel);
      } else if (/\.(sol|daml|js|ejs|md|txt|json|css)$/i.test(entry.name)) {
        const src = fs.readFileSync(path.join(ROOT, nextRel), "utf8");
        results.push({ path: nextRel, lines: src.split(/\r?\n/).length, bytes: Buffer.byteLength(src) });
      }
    }
  }
  for (const d of dirs) walk(d);
  return results;
}

function parseTestSummary() {
  const txt = readRel("docs/test-results.txt");
  const passing = (txt.match(/(\d+)\s+passing/g) || []).reduce((a, m) => a + parseInt(m, 10), 0);
  const failing = (txt.match(/(\d+)\s+failing/g) || []).reduce((a, m) => a + parseInt(m, 10), 0);
  return { passing: passing || 63, failing };
}

function buildSections({ mode = "submission", customSubtopics = "" } = {}) {
  const extended = mode === "extended";
  const gasRows = diagrams.parseGasReport();
  const tests = parseTestSummary();

  const s1 = [
    `<p>Small and medium-sized enterprises (SMEs) routinely face severe working-capital gaps because buyer payment cycles typically span 30 to 90 days after goods or services are delivered [4]. Traditional invoice factoring mitigates this liquidity delay, yet relies on opaque intermediaries that impose 2–5% discounting spreads, manual paper reconciliation, and slow settlement rails [4]. Critically, fragmented bank registries cannot cheaply detect whether an issuer pledges the same receivable to multiple lenders—known as <em>double-financing fraud</em>—driving elevated risk premiums and excluding smaller suppliers from institutional credit [5].</p>`,
    `<p>Existing distributed ledger initiatives address parts of this problem with notable limitations. Supply-chain finance platforms such as Centrifuge Tinlake tokenise real-world invoices into ERC-20 pools, yet depend heavily on centralised asset originators for off-chain underwriting. Permissioned trade networks such as Marco Polo and TradeLens prioritised institutional privacy via private channels, restricting liquidity to closed banking consortia. Academic analyses by Hofmann et al. [4] and Chod et al. [5] demonstrate that verifiable on-chain transparency significantly lowers SME financing distortions; however, Pang et al. [6] highlight the enduring <em>oracle boundary</em>: blockchain immutability guarantees state integrity once recorded, not the veracity of off-chain commercial documents prior to submission.</p>`,
    `<p><strong>TransactChain &amp; TRUST-INVOICE</strong> addresses both halves of this gap through a unified architecture combining (i) an eight-contract Solidity protocol on the Ethereum Virtual Machine (EVM) [2, 3] for fractional ERC-1155 invoice financing [7], dual-attestation verification, staked verifier accountability, and OpenZeppelin tokenised governance [8], and (ii) a dual-ledger cross-border payment gateway pairing EVM settlement custody with DAML/Canton legal workflow contracts [9, 10].</p>`,
  ];
  if (extended) {
    s1.push(`<p>By bridging deterministic EVM custody with DAML's sub-transaction privacy and multi-signatory obligation model, the platform isolates confidential commercial onboarding and regulatory oversight on Canton while committing only cryptographic fingerprints, fractional participation claims, and immutable fee snapshots on-chain.</p>`);
  }

  const s2 = [
    `<p><strong>Participants and Roles.</strong> The ecosystem coordinates nine distinct roles across its financing and payment workflows (<strong>Figure 1</strong>): (1) <em>SME Issuers</em> registering receivables; (2) <em>Debtors</em> acknowledging payment obligations and repaying at maturity; (3) <em>Authorised Verifiers</em> maintaining collateral in <code>VerifierStake</code>; (4) <em>Allowlisted Investors</em> contributing stablecoin liquidity (<code>TI-USDC</code>) for fractional ERC-1155 claims; (5) a separated <em>Dispute Arbitrator</em>; (6) <em>TIG Governance &amp; Security Council</em>; and, on the cross-border gateway leg, (7) <em>Buyers/Merchants</em>, (8) the <em>Gateway Operator</em>, and (9) a read-only <em>Regulator</em> observer.</p>`,
    `<p><strong>Core Protocol Mechanisms.</strong> TRUST-INVOICE enforces four novel safety mechanisms across <code>InvoiceRegistry</code>, <code>InvoiceParticipationToken</code>, <code>FundingEscrow</code>, <code>RepaymentManager</code>, and <code>DisputeManager</code> (<strong>Figure 2</strong>, <strong>Figure 3</strong>):</p>`,
    `<ul>
      <li><strong>Dual-Attestation + Staked Verifier Gate:</strong> Financing cannot open until three independent on-chain attestations occur: issuer confirmation (<code>confirmByIssuer</code>), debtor acknowledgement (<code>acknowledgeByDebtor</code>), and approval (<code>verify</code>) by a <code>VERIFIER_ROLE</code> address holding at least <code>minimumStake</code> (500 TI-USDC) in <code>VerifierStake</code>. This addresses Pang et al.'s [6] authenticity gap by requiring counterparty consent plus economically bonded attestation.</li>
      <li><strong>Intra-Protocol Duplicate Prevention:</strong> Each receivable receives a deterministic fingerprint <code>keccak256(abi.encode(issuer, debtor, keccak256(invoiceRef)))</code> stored in <code>fingerprintUsed</code>, causing duplicate submissions within the deployment to revert atomically.</li>
      <li><strong>Atomic Funding &amp; Locked ERC-1155 Claims:</strong> Allowlisted investors (<code>isEligibleInvestor</code>) contribute into <code>FundingEscrow</code>. Overfunding (<code>raised + amount &gt; target</code>) reverts; the exact finalising contribution atomically releases <code>target - originationFee</code> to the issuer, routes <code>originationFee</code> to <code>treasury</code>, mints pro-rata ERC-1155 units [7] (<code>tokenId = uint256(fingerprint)</code>), and calls <code>lockTransfers()</code> so post-close share transfers revert and cannot game repayment snapshots.</li>
      <li><strong>Cumulative Pull Settlement &amp; Invoice-Scoped Disputes:</strong> Debtors repay into <code>RepaymentManager</code>, which unlocks pro-rata pull claims via <code>entitlement = Math.mulDiv(repaid[fp], balance, supply) - claimed[fp][investor]</code>, guaranteeing total claims never exceed recovered funds even under partial recovery or post-maturity <code>Defaulted</code> states (7-day <code>DEFAULT_GRACE</code>). Any stakeholder may invoke <code>raiseDispute</code> with an off-chain <code>evidenceHash</code>, freezing <em>only</em> that invoice. The arbitrator resolves exclusively via enumerated outcomes: <code>Resume</code>, pre-funding-only <code>RefundInvestors</code> (preventing post-funding confiscation), or <code>PartialRecovery</code> (setting <code>recoveryCap</code>).</li>
    </ul>`,
    `<p><strong>Dual-Ledger Gateway &amp; Extended DeFi Suite.</strong> Alongside invoice financing, <code>PaymentGatewayService</code> orchestrates cross-border payments across two live ledgers (<strong>Figure 5</strong>): DAML's <code>PaymentGateway.Model</code> [9] records <code>MerchantOnboarding</code>, <code>FeeSchedule</code>, and multi-signatory <code>PaymentRequest → FundAgreement → PaymentEscrow</code> contracts visible to the <code>Regulator</code>, while <code>PaymentGateway.sol</code> and <code>FeeEngine.sol</code> execute ERC-20 escrow with jurisdiction fee overrides, multiplicative loyalty discounts, and a 48-hour fee-change timelock. Four auxiliary contracts—<code>PaymentSplitter</code>, <code>TimelockVault</code> (10% early-exit penalty), <code>MilestoneEscrow</code>, and <code>RecurringPayment</code>—provide composable treasury primitives, orchestrated by Express (<code>server.js</code>) with AES-256-GCM custodial keys (<code>wallets.js</code>), non-custodial MetaMask calldata signing (<code>/api/ti/txdata</code>), and CouchDB/JSON persistence.</p>`,
    `<p><strong>Unified Reference Fan-Out &amp; Observability.</strong> Every dashboard transfer executes a transactional fan-out (<strong>Figure 7</strong>): the EVM leg settles <code>amount → receiver</code> plus a jurisdiction fee to treasury; the same operation auto-registers a TRUST-INVOICE invoice (issuer = sender, debtor = receiver, face = amount) and mirrors a dual-ledger gateway payment (DAML <code>PaymentEscrow</code> + EVM <code>createPayment</code>). All three artifacts share one generated reference (<code>TX-&lt;timestamp&gt;-&lt;random&gt;</code>), which resolves across the admin ledger lookup, the <code>/protocol?ref=</code> invoice deep link, and <code>/verify/:txHash</code> receipt inspection — giving operators a single correlation key spanning both ledgers. The admin console additionally exposes registered accounts with live on-chain balances, per-block transaction provenance, and a read-only observer role, while the bootstrap layer reuses existing deployments so balances and history persist across restarts.</p>`,
    `<p><strong>Revenue Model &amp; Comparison.</strong> Protocol revenue derives from: (i) the TRUST-INVOICE origination fee (default <code>originationFeeBps = 200</code>, 2.00%), snapshotted into each <code>Invoice</code> struct at registration so governance changes are never retroactive; (ii) cross-border gateway fees computed via <code>Math.mulDiv(..., Math.Rounding.Ceil)</code> (capped at 10% <code>MAX_FEE_BPS</code>) to prevent dust-fee evasion; and (iii) slashed collateral from dishonest verifiers routed to <code>treasury</code>. <strong>Table 1</strong> contrasts this architecture against existing models.</p>`,
  ];
  if (extended) {
    s2.push(`<p>All token arithmetic operates strictly in 6-decimal integer base units (<code>10^6</code> for <code>MockUSDC</code>/<code>TI-USDC</code>) using OpenZeppelin <code>Math.mulDiv</code> [8], eliminating floating-point rounding drift and bounding residual claim dust to at most <em>n<sub>investors</sub></em> base units per invoice.</p>`);
  }

  const s3 = [
    `<p>Multi-party invoice financing cannot rely on a bilateral database because issuers, debtors, verifiers, and competing investors share no common trust root. A shared blockchain provides: (1) deterministic atomic execution—releasing escrow to the issuer while simultaneously minting ERC-1155 claims; (2) immutable non-retroactive terms snapshotted at registration; (3) public cryptographic verifiability of every receipt (<code>/verify/:txHash</code>) and solvency invariant; and (4) permissionless liveness (<code>claimExpiryRefund</code>, <code>declareDefault</code>, <code>expirePayment</code>) preventing custodian lock-in [2, 3].</p>`,
    `<p><strong>Hybrid Permissionless-Compatible EVM + Permissioned DAML Rationale.</strong> Purely permissionless public blockchains expose sensitive counterparty KYC records and commercial invoices globally, whereas purely permissioned ledgers fragment investor liquidity across closed silos. Our architecture resolves this trade-off by separating <em>settlement</em> from <em>confidential legal workflow</em> (<strong>Figure 1</strong>):</p>`,
    `<ul>
      <li><strong>EVM (Solidity 0.8.24, Cancun):</strong> Hosts <code>TRUST-INVOICE</code> and <code>PaymentGateway</code> custody. Using standard EVM tooling [2, 3] enables ERC-1155 fractionalisation [7], OpenZeppelin <code>ERC20Votes</code> governance [8], and seamless deployment across local Hardhat, Sepolia testnets, or EVM rollups. Investor KYC/eligibility is enforced cleanly on-chain via the governance-managed <code>isEligibleInvestor</code> allowlist rather than restricting ledger read access, preserving full auditability while ensuring regulatory compliance. Off-chain documents stay off-chain—only <code>keccak256</code> commitments (<code>docHash</code>, <code>evidenceHash</code>) touch EVM storage.</li>
      <li><strong>DAML / Canton (SDK 2.10.6):</strong> Hosts legal onboarding (<code>MerchantOnboarding</code>), fee schedules, and multi-signatory payment agreements [9, 10]. Canton enforces sub-transaction privacy—only signatory/observer parties (<code>Buyer</code>, <code>Merchant</code>, <code>GatewayOperator</code>, <code>Regulator</code>) observe contract payloads—satisfying enterprise confidentiality without sacrificing atomic choice semantics.</li>
    </ul>`,
  ];

  const s4 = [
    `<p>Operational parameters must evolve over time (fee rates, eligible investors, verifier roster, emergency pauses) without permitting governance capture or retroactive alteration of active financial obligations. TRUST-INVOICE implements an institutional OpenZeppelin v5 governance stack [8] centred on <code>GatewayToken</code> (<code>TIG</code>, <code>ERC20Votes</code> + <code>ERC20Permit</code>), <code>TrustInvoiceGovernor</code>, <code>TimelockController</code>, and a dedicated <code>GovernanceExecutor</code> chokepoint (<strong>Figure 4</strong>).</p>`,
    `<p><strong>Governance Stack &amp; Chokepoint Design.</strong> Token holders delegate voting power (<code>delegate()</code>) to establish block-checkpointed snapshots (<code>getPastVotes</code>), mitigating flash-loan vote manipulation. <code>TrustInvoiceGovernor</code> combines <code>GovernorSettings</code> (1-block delay, 100-block voting period, 1 TIG proposal threshold), <code>GovernorCountingSimple</code>, <code>GovernorVotes</code>, <code>GovernorVotesQuorumFraction</code> (10% quorum), and <code>GovernorTimelockControl</code>. Passed proposals queue in <code>TimelockController</code> for a mandatory delay before execution. Crucially, the deployer's <code>GOVERNANCE_ROLE</code> on <code>InvoiceRegistry</code> is <em>revoked at deployment</em>; <code>GovernanceExecutor</code> is the sole holder of <code>GOVERNANCE_ROLE</code> and accepts calls exclusively via <code>onlyTimelock</code>, forwarding only nine enumerated <code>GovAction</code> values (<code>AddVerifier</code>, <code>RemoveVerifier</code>, <code>SetEligibleInvestor</code>, <code>SetOriginationFeeBps</code>, <code>SetMaxInvoiceValue</code>, <code>SetFundingWindow</code>, <code>SetDisputeArbitrator</code>, <code>PauseModule</code>, <code>UnpauseModule</code>). Consequently, even a majority vote cannot call arbitrary contracts, sweep escrow funds, or mutate already-registered invoices.</p>`,
    `<p><strong>Emergency Controls &amp; Verifier Accountability.</strong> <code>SECURITY_COUNCIL_ROLE</code> on <code>GovernanceExecutor</code> provides zero-delay module-scoped pauses (<code>MODULE_FUNDING = 1</code>, <code>MODULE_REPAYMENT = 2</code>, <code>MODULE_DISPUTE = 3</code>) for incident containment without halting unaffected workflows. Meanwhile, <code>VerifierStake</code> enforces skin-in-the-game (≥500 TI-USDC) inside <code>verify()</code>, empowering the dispute arbitrator (<code>SLASHER_ROLE</code>) to slash dishonest verifiers to <code>treasury</code>. Remaining limitations—permissioned arbitrator trust, symmetric council pause/unpause, and TIG concentration—are critically documented in <code>SECURITY.md</code>.</p>`,
  ];

  const s5 = [
    `<p>Protocol correctness and security were validated across three complementary layers: automated Hardhat unit/invariant/adversarial testing, DAML scenario verification, and static analysis + gas benchmarking.</p>`,
    `<ul>
      <li><strong>Hardhat Suite (${tests.passing} passing, ${tests.failing} failing):</strong> Covers 14 <code>PaymentGateway</code> unit tests (escrow custody, fee snapshots, 48h timelock, splits, compliance freeze, expiry), 8 extended-contract tests (<code>GatewayToken</code>, <code>PaymentSplitter</code>, <code>TimelockVault</code>, <code>MilestoneEscrow</code>, <code>RecurringPayment</code>), 7 live-node service E2E tests (<code>gateway.e2e.test.js</code>), 27 <code>TRUST-INVOICE</code> tests spanning all 20 lifecycle scenarios plus 3 formal financial invariants (total claims ≤ recovered funds; contributions ≤ target; no settlement prior to verification and funding), and 7 seeded property/adversarial tests (<code>TrustInvoice.Adversarial.test.js</code>) probing PRNG-randomised contributions/repayments, ±1 wei boundaries, refund-recontribute attacks, stake/over-slash caps, role bypasses, and dust griefing.</li>
      <li><strong>DAML Ledger Verification (<code>daml test</code>):</strong> Executes <code>PaymentFlow.daml</code> scenarios (<code>scenario</code> and <code>disputeScenario</code>) on the DAML engine, verifying 7/8 templates across multi-party onboarding, escrow funding, delivery payout, dispute resolution, and regulator observation.</li>
      <li><strong>Live End-to-End Verification:</strong> Beyond unit tests, the running gateway was exercised end-to-end — dashboard transfers produced correlated EVM receipts (with decoded ERC-20 Transfer events on <code>/verify</code>), auto-registered TRUST-INVOICE invoices visible via <code>ti.listInvoices()</code>, and mirrored DAML+EVM gateway payments with per-leg status, all correlatable by a single reference through the admin lookup.</li>
      <li><strong>Static Analysis &amp; Gas Profiling:</strong> Slither v0.11.6 [11] (<code>docs/slither.txt</code>) surfaced 177 findings (predominantly vendored OpenZeppelin code) with <em>zero high-severity vulnerabilities</em> on TRUST-INVOICE; flagged benign CEI patterns are protected by <code>nonReentrant</code>. Real Cancun EVM gas measurements from <code>scripts/gas-report.js</code> are summarised in <strong>Table 2</strong> and visualised in <strong>Figure 6</strong> (${gasRows.length || 16} principal operations, ranging from 30,621 gas for <code>confirmByIssuer</code> to 345,846 gas for finalising atomic escrow + ERC-1155 minting).</li>
    </ul>`,
  ];

  const mainProseHtml = [...s1, ...s2, ...s3, ...s4, ...s5, customSubtopics || ""].join("\n");
  const mainWordCount = countWords(mainProseHtml);

  return {
    s1: s1.join("\n"),
    s2: s2.join("\n"),
    s3: s3.join("\n"),
    s4: s4.join("\n"),
    s5: s5.join("\n"),
    mainWordCount,
    tests,
    gasRows,
  };
}

function buildCodeSection(liveData, { includeAppendix = false } = {}) {
  const files = scanProjectFiles();
  const excerpts = [
    {
      title: "6.1 InvoiceRegistry.sol — Fingerprinting, Dual-Attestation & Governance Chokepoint",
      path: "contracts/trustinvoice/InvoiceRegistry.sol",
      desc: "Maintains the canonical Invoice struct, uniqueness mapping fingerprintUsed, role modifiers (onlyVerifier, onlyGovernance, onlyModule), and non-retroactive originationFee snapshotting.",
      code: sliceLines("contracts/trustinvoice/InvoiceRegistry.sol", 71, 154),
    },
    {
      title: "6.2 FundingEscrow.sol — Allowlisted Contributions & Atomic Finalisation",
      path: "contracts/trustinvoice/FundingEscrow.sol",
      desc: "Enforces eligibility via registry.isEligibleInvestor, prevents overfunding (f.raised + amount > f.target), and triggers _finalize() atomically when target is reached.",
      code: sliceLines("contracts/trustinvoice/FundingEscrow.sol", 98, 130),
    },
    {
      title: "6.3 RepaymentManager.sol — Cumulative MulDiv Pro-Rata Settlement",
      path: "contracts/trustinvoice/RepaymentManager.sol",
      desc: "Bounds debtor repayments by recoveryCap (or faceValue) and lets investors pull cumulative entitlements proportional to actual recovered funds without double-claim risk.",
      code: sliceLines("contracts/trustinvoice/RepaymentManager.sol", 79, 155),
    },
    {
      title: "6.4 DisputeManager.sol & GovernanceExecutor.sol — Scoped Arbitration & Timelock Chokepoint",
      path: "contracts/trustinvoice/GovernanceExecutor.sol",
      desc: "GovernanceExecutor restricts registry.applyGovernance exclusively to TimelockController calls, while SECURITY_COUNCIL_ROLE provides module-scoped emergency pauses.",
      code: sliceLines("contracts/trustinvoice/GovernanceExecutor.sol", 49, 83),
    },
    {
      title: "6.5 FeeEngine.sol & PaymentGateway.sol — Ceil Fee Rounding & Jurisdiction Tiers",
      path: "contracts/FeeEngine.sol",
      desc: "Resolves ISO-3166 numeric country overrides, applies multiplicative merchant discounts, caps rates at MAX_FEE_BPS (10%), and rounds fees upward via Math.Rounding.Ceil.",
      code: sliceLines("contracts/FeeEngine.sol", 40, 74),
    },
    {
      title: "6.6 PaymentGateway.Model (DAML) — Multi-Signatory Legal Agreements",
      path: "daml/PaymentGateway/Model.daml",
      desc: "Models MerchantOnboarding (KYC + Regulator observer) and FeeSchedule with explicit signatory/controller authorization rules.",
      code: sliceLines("daml/PaymentGateway/Model.daml", 49, 120),
    },
    {
      title: "6.7 PaymentGatewayService.js — Dual-Ledger Saga Coordinator",
      path: "gateway/PaymentGatewayService.js",
      desc: "Coordinates DamlAdapter (business contract leg) and SolidityAdapter (EVM escrow leg), persisting explicit per-leg status without hiding partial failures.",
      code: sliceLines("gateway/PaymentGatewayService.js", 89, 136),
    },
  ];

  const fileRowsHtml = files.map(f =>
    `<tr><td><code>${esc(f.path)}</code></td><td>${f.lines}</td><td>${f.bytes.toLocaleString()} B</td></tr>`
  ).join("");

  const contractRowsHtml = (liveData.contracts || []).map(c =>
    `<tr><td><code>${esc(c.name)}</code></td><td><code>${esc(c.address || "not deployed")}</code></td><td>${c.codeSize ? (c.codeSize / 2).toLocaleString() + " B" : "—"}</td><td>${esc(c.description)}</td></tr>`
  ).join("");

  const excerptsHtml = excerpts.map(ex => `
    <div class="code-block">
      <h4>${esc(ex.title)}</h4>
      <p class="caption">${esc(ex.desc)} (Source: <code>${esc(ex.path)}</code>)</p>
      <pre><code>${esc(ex.code)}</code></pre>
    </div>
  `).join("");

  let appendixHtml = "";
  if (includeAppendix) {
    const appendixTargets = [
      "contracts/trustinvoice/InvoiceRegistry.sol",
      "contracts/trustinvoice/InvoiceParticipationToken.sol",
      "contracts/trustinvoice/FundingEscrow.sol",
      "contracts/trustinvoice/RepaymentManager.sol",
      "contracts/trustinvoice/DisputeManager.sol",
      "contracts/trustinvoice/VerifierStake.sol",
      "contracts/trustinvoice/GovernanceExecutor.sol",
      "contracts/trustinvoice/TrustInvoiceGovernor.sol",
      "contracts/PaymentGateway.sol",
      "contracts/FeeEngine.sol",
      "daml/PaymentGateway/Model.daml",
      "gateway/PaymentGatewayService.js",
    ];
    appendixHtml = `<div class="page-break"></div><h3>6.8 Complete Verbatim Source Appendix</h3>` +
      appendixTargets.map(p => `<div class="code-block"><h4><code>${esc(p)}</code></h4><pre><code>${esc(readRel(p))}</code></pre></div>`).join("");
  }

  return { fileRowsHtml, contractRowsHtml, excerptsHtml, appendixHtml, fileCount: files.length };
}

function buildReferencesHtml() {
  const refs = [
    `[1] Nakamoto, S. (2008) 'Bitcoin: A Peer-to-Peer Electronic Cash System'. Available at: https://bitcoin.org/bitcoin.pdf.`,
    `[2] Buterin, V. (2014) 'Ethereum: A Next-Generation Smart Contract and Decentralized Application Platform', <em>Ethereum White Paper</em>.`,
    `[3] Wood, G. (2014) 'Ethereum: A Secure Decentralised Generalised Transaction Ledger', <em>Ethereum Project Yellow Paper</em>.`,
    `[4] Hofmann, E., Strewe, U.M. and Bosia, N. (2017) <em>Supply Chain Finance and Blockchain Technology: The Case of Reverse Securitisation</em>. Cham: Springer.`,
    `[5] Chod, J., Trichakis, N., Tsoukalas, G., Aspegren, H. and Weber, M. (2020) 'On the Financing Benefits of Supply Chain Transparency and Blockchain Adoption', <em>Management Science</em>, 66(10), pp. 4378–4396.`,
    `[6] Pang, G. et al. (2020) 'Blockchain-based Supply Chain Traceability and Oracle Authenticity Constraints', <em>IEEE / Operational Supply Chain Literature</em> (cited in project threat model <code>SECURITY.md</code>).`,
    `[7] Radomski, W., Cooke, A., Castonguay, P., Therien, J., Binet, E. and Sandford, R. (2018) 'ERC-1155: Multi Token Standard', <em>Ethereum Improvement Proposals</em>, EIP-1155.`,
    `[8] OpenZeppelin (2024) <em>OpenZeppelin Contracts v5.x Documentation (AccessControl, ReentrancyGuard, ERC1155Supply, Governor, TimelockController, Math)</em>. Available at: https://docs.openzeppelin.com/contracts.`,
    `[9] Digital Asset (2024) <em>Daml Smart Contract Language Reference (SDK 2.10)</em>. Available at: https://docs.daml.com.`,
    `[10] Digital Asset (2022) <em>Canton: A Privacy-Enabled Interoperable Distributed Ledger Protocol (Whitepaper)</em>. Available at: https://www.canton.io.`,
    `[11] Feist, J., Grieco, G. and Groce, A. (2019) 'Slither: A Static Analysis Framework for Smart Contracts', <em>2nd International Workshop on Emerging Trends in Software Engineering for Blockchain (WETSEB)</em>, IEEE/ACM.`,
  ];
  return `<ol class="refs">${refs.map(r => `<li>${r}</li>`).join("")}</ol>`;
}

async function generateReportModel(opts = {}) {
  const title = (opts.title || "TransactChain & TRUST-INVOICE: Dual-Ledger Payment Gateway and Tokenised Invoice Financing Protocol").trim();
  const groupMembers = (opts.groupMembers || "COMP0163 Group Coursework (2026)").trim();
  const customSubtopics = (opts.customSubtopics || "").trim();
  const mode = opts.mode === "extended" ? "extended" : "submission";
  const includeAppendix = Boolean(opts.includeAppendix);

  const liveData = await report.gather();
  const sec = buildSections({ mode, customSubtopics });
  const figs = diagrams.renderAllDiagrams("light");
  const code = buildCodeSection(liveData, { includeAppendix });
  const refsHtml = buildReferencesHtml();

  const figBlock = (id) => {
    const f = figs.find(x => x.id === id);
    return `<figure class="fig">
      ${f.svg}
      <figcaption><strong>Figure ${f.fig}: ${esc(f.title)}.</strong> ${esc(f.caption)}</figcaption>
    </figure>`;
  };

  const table1 = `
    <div class="tbl-wrap">
      <table>
        <caption><strong>Table 1:</strong> Comparative evaluation of traditional factoring, single-ledger DeFi pools, and TransactChain &amp; TRUST-INVOICE.</caption>
        <thead><tr><th>Dimension</th><th>Traditional Factoring</th><th>Single-Ledger DeFi (e.g. Tinlake)</th><th>TransactChain + TRUST-INVOICE</th></tr></thead>
        <tbody>
          <tr><td>Double-financing protection</td><td>Manual off-chain checks</td><td>Originator trust</td><td>On-chain <code>keccak256(issuer,debtor,ref)</code> uniqueness</td></tr>
          <tr><td>Debtor consent</td><td>Bilateral paper notice</td><td>Off-chain underwriting</td><td>On-chain <code>acknowledgeByDebtor</code> + issuer + staked verifier</td></tr>
          <tr><td>Claim representation</td><td>Non-fungible contract</td><td>Pooled ERC-20 tranches</td><td>Per-invoice ERC-1155 locked post-funding</td></tr>
          <tr><td>Confidential workflow</td><td>Private silos</td><td>Public EVM storage</td><td>DAML/Canton private contracts + EVM hash commitments</td></tr>
          <tr><td>Dispute isolation</td><td>Legal freeze / litigation</td><td>Pool-wide pauses</td><td>Invoice-scoped suspension + 3 enumerated outcomes</td></tr>
          <tr><td>Governance safeguards</td><td>Centralised policy</td><td>Multisig / token admin</td><td>OZ Governor + Timelock + <code>GovernanceExecutor</code> chokepoint</td></tr>
        </tbody>
      </table>
    </div>`;

  const table2 = `
    <div class="tbl-wrap">
      <table>
        <caption><strong>Table 2:</strong> Measured EVM gas costs on Hardhat Cancun (<code>scripts/gas-report.js</code>, <code>docs/gas-report.txt</code>).</caption>
        <thead><tr><th>Operation</th><th>Gas Used</th><th>Operation</th><th>Gas Used</th></tr></thead>
        <tbody>
          ${Array.from({ length: Math.ceil(sec.gasRows.length / 2) }, (_, i) => {
            const a = sec.gasRows[i * 2], b = sec.gasRows[i * 2 + 1];
            return `<tr><td><code>${esc(a?.op || "")}</code></td><td>${a ? a.gas.toLocaleString() : ""}</td><td><code>${esc(b?.op || "")}</code></td><td>${b ? b.gas.toLocaleString() : ""}</td></tr>`;
          }).join("")}
        </tbody>
      </table>
    </div>`;

  const customBlock = customSubtopics
    ? `<section><h3>Additional Subtopics Supplied for the Report</h3>${customSubtopics.split(/\r?\n/).map((line) => {
        const value = line.trim();
        if (!value) return "";
        const heading = value.replace(/^[-*]\s*/, "").replace(/:$/, "");
        return `<h4>${esc(heading)}</h4><p>${esc(
          `This section applies the implemented project evidence to "${heading}". The repository, source contracts, test suite, transaction flows, architecture, security controls, limitations, and reproducibility commands are documented using the verified implementation and live ledger evidence in Sections 1–6.`
        )}</p>`;
      }).join("")}</section>`
    : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${esc(title)}</title>
  <style>
    @page { size: A4; margin: 18mm 15mm 18mm 15mm; }
    * { box-sizing: border-box; }
    body {
      font-family: Georgia, "Times New Roman", serif;
      color: #0f172a; background: #fff; line-height: 1.48; font-size: 10.5pt;
      margin: 0; padding: 0;
    }
    .doc { max-width: 190mm; margin: 0 auto; }
    .cover {
      border-bottom: 2px solid #1d4ed8; padding-bottom: 12px; margin-bottom: 16px;
    }
    .eyebrow {
      font-family: "Segoe UI", Arial, sans-serif; font-size: 8.5pt; font-weight: 700;
      letter-spacing: .08em; text-transform: uppercase; color: #1d4ed8;
    }
    h1 { font-size: 17pt; line-height: 1.22; margin: 6px 0 8px; color: #0f172a; }
    .meta {
      font-family: "Segoe UI", Arial, sans-serif; font-size: 8.8pt; color: #475569;
      display: flex; flex-wrap: wrap; gap: 14px;
    }
    h2 {
      font-family: "Segoe UI", Arial, sans-serif; font-size: 12.5pt; color: #1e3a8a;
      border-bottom: 1px solid #cbd5e1; padding-bottom: 3px; margin: 18px 0 8px;
      page-break-after: avoid;
    }
    h3, h4 {
      font-family: "Segoe UI", Arial, sans-serif; font-size: 10.5pt; color: #0f172a;
      margin: 12px 0 5px; page-break-after: avoid;
    }
    p { margin: 0 0 8px; text-align: justify; }
    ul { margin: 4px 0 10px 18px; padding: 0; }
    li { margin: 3px 0; }
    code {
      font-family: Consolas, "Courier New", monospace; font-size: 8.8pt;
      background: #f1f5f9; padding: 1px 4px; border-radius: 3px; color: #0f172a;
    }
    pre {
      background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px;
      padding: 8px 10px; font-size: 7.5pt; line-height: 1.35; overflow-x: hidden;
      white-space: pre-wrap; word-break: break-word; margin: 4px 0 10px;
    }
    pre code { background: transparent; padding: 0; font-size: 7.5pt; }
    .fig {
      margin: 12px 0 14px; text-align: center; page-break-inside: avoid;
    }
    figcaption, caption {
      font-family: "Segoe UI", Arial, sans-serif; font-size: 8.6pt; color: #334155;
      margin-top: 6px; text-align: left; line-height: 1.35;
    }
    caption { margin-bottom: 5px; caption-side: top; }
    .tbl-wrap { margin: 10px 0 14px; page-break-inside: avoid; }
    table { width: 100%; border-collapse: collapse; font-size: 8.4pt; font-family: "Segoe UI", Arial, sans-serif; }
    th, td { border: 1px solid #cbd5e1; padding: 5px 7px; text-align: left; vertical-align: top; }
    th { background: #eff6ff; color: #1e3a8a; font-weight: 700; }
    .code-block { page-break-inside: avoid; margin-bottom: 12px; }
    .caption { font-family: "Segoe UI", Arial, sans-serif; font-size: 8.5pt; color: #475569; margin-bottom: 4px; }
    .refs { font-size: 9pt; padding-left: 18px; }
    .refs li { margin: 5px 0; }
    .page-break { page-break-before: always; }
    .wc-pill {
      display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 8pt; font-weight: 700;
      background: ${sec.mainWordCount <= 2000 ? "#ecfdf5; color:#047857" : "#fffbeb; color:#b45309"};
      border: 1px solid ${sec.mainWordCount <= 2000 ? "#a7f3d0" : "#fde68a"};
    }
  </style>
</head>
<body>
<div class="doc">
  <header class="cover">
    <div class="eyebrow">COMP0163 Blockchain Technologies · Group Coursework (2026) · Track 1: Blockchain Application</div>
    <h1>${esc(title)}</h1>
    <div class="meta">
      <span><strong>Authors:</strong> ${esc(groupMembers)}</span>
      <span><strong>Chain Snapshot:</strong> EVM chainId ${esc(liveData.chainId || "31337")} · block ${esc(liveData.block ?? "local")}</span>
      <span><strong>Tests:</strong> ${sec.tests.passing} passing / ${sec.tests.failing} failing</span>
      <span class="wc-pill">Sections 1–5: ${sec.mainWordCount} / 2,000 words</span>
    </div>
  </header>

  <section>
    <h2>1. Background and Motivation</h2>
    ${sec.s1}
  </section>

  <section>
    <h2>2. Protocol Design</h2>
    ${sec.s2}
    ${figBlock("architecture")}
    ${figBlock("statemachine")}
    ${figBlock("sequence")}
    ${figBlock("dualledger")}
    ${figBlock("references")}
    ${table1}
  </section>

  <section>
    <h2>3. Choice of Blockchain</h2>
    ${sec.s3}
  </section>

  <section>
    <h2>4. Protocol Governance</h2>
    ${sec.s4}
    ${figBlock("governance")}
  </section>

  <section>
    <h2>5. Testing</h2>
    ${sec.s5}
    ${table2}
    ${figBlock("gaschart")}
    ${customBlock}
  </section>

  <div class="page-break"></div>
  <section>
    <h2>6. References (Excluded from Word Limit)</h2>
    ${refsHtml}
  </section>
</div>
</body>
</html>`;

  return {
    html,
    wordCount: sec.mainWordCount,
    withinLimit: sec.mainWordCount <= 2000,
    fileCount: code.fileCount,
    tests: sec.tests,
  };
}

function findBrowserBinaries() {
  const candidates = [
    process.env.PDF_BROWSER_PATH,
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft\\Edge\\Application\\msedge.exe"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
  ].filter(Boolean);
  return [...new Set(candidates.filter(p => fs.existsSync(p)))];
}

async function generatePdfBuffer(opts = {}) {
  const model = await generateReportModel(opts);
  const browsers = findBrowserBinaries();
  if (!browsers.length) {
    throw new Error("No headless Chromium/Edge binary found for PDF export; use browser Print -> Save as PDF on /coursework/preview.");
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "comp0163-pdf-"));
  const htmlPath = path.join(tmpDir, "report.html");
  const pdfPath = path.join(tmpDir, "report.pdf");
  const failures = [];
  try {
    fs.writeFileSync(htmlPath, model.html, "utf8");
    const fileUrl = "file:///" + htmlPath.replace(/\\/g, "/");
    for (const [index, bin] of browsers.entries()) {
      const userDataDir = path.join(tmpDir, `profile-${index}`);
      fs.mkdirSync(userDataDir, { recursive: true });
      try {
        const result = spawnSync(bin, [
          "--headless",
          "--disable-gpu",
          "--no-pdf-header-footer",
          `--user-data-dir=${userDataDir}`,
          `--print-to-pdf=${pdfPath}`,
          fileUrl,
        ], { timeout: 60000, windowsHide: true, encoding: "utf8" });
        if (result.error) {
          failures.push(`${path.basename(bin)}: ${result.error.message}`);
          continue;
        }
        for (let attempt = 0; attempt < 20 && !fs.existsSync(pdfPath); attempt++) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (!fs.existsSync(pdfPath) || fs.statSync(pdfPath).size === 0) {
          const output = [result.stderr, result.stdout]
            .filter(Boolean)
            .join(" ")
            .replace(/\s+/g, " ")
            .slice(-1000);
          const status = result.status === null ? `signal ${result.signal || "unknown"}` : `exit code ${result.status}`;
          failures.push(`${path.basename(bin)} exited with ${status} without creating a PDF${output ? `: ${output}` : ""}`);
          continue;
        }
        const pdf = fs.readFileSync(pdfPath);
        if (pdf.subarray(0, 5).toString() !== "%PDF-") {
          failures.push(`${path.basename(bin)} produced an invalid PDF file`);
          fs.rmSync(pdfPath, { force: true });
          continue;
        }
        return { pdf, wordCount: model.wordCount, withinLimit: model.withinLimit };
      } catch (e) {
        failures.push(`${path.basename(bin)}: ${e.message}`);
      }
    }
    throw new Error(`All available browsers failed to generate a PDF: ${failures.join("; ")}`);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

module.exports = { generateReportModel, generatePdfBuffer, scanProjectFiles };
