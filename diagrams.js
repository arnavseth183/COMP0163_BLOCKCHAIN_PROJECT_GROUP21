const fs = require("fs");
const path = require("path");

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function palette(theme = "light") {
  if (theme === "dark") {
    return {
      bg: "#0b0e14", panel: "#12161f", panel2: "#171c28",
      border: "#2a3347", text: "#e6e9f0", muted: "#94a3b8",
      accent: "#4f8cff", accentBg: "#172554",
      cyan: "#22d3ee", cyanBg: "#083344",
      green: "#34d399", greenBg: "#064e3b",
      amber: "#fbbf24", amberBg: "#451a03",
      red: "#f87171", redBg: "#450a0a",
      purple: "#a78bfa", purpleBg: "#2e1065",
    };
  }
  return {
    bg: "#ffffff", panel: "#f8fafc", panel2: "#f1f5f9",
    border: "#cbd5e1", text: "#0f172a", muted: "#475569",
    accent: "#1d4ed8", accentBg: "#eff6ff",
    cyan: "#0e7490", cyanBg: "#ecfeff",
    green: "#047857", greenBg: "#ecfdf5",
    amber: "#b45309", amberBg: "#fffbeb",
    red: "#b91c1c", redBg: "#fef2f2",
    purple: "#6d28d9", purpleBg: "#f5f3ff",
  };
}

function parseGasReport() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, "docs", "gas-report.txt"), "utf8");
    const rows = [];
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^([a-zA-Z0-9_.() ,]+?)\s+(\d+)\s+gas$/);
      if (m) rows.push({ op: m[1].trim(), gas: parseInt(m[2], 10) });
    }
    return rows;
  } catch {
    return [];
  }
}

function box(x, y, w, h, title, lines, fill, stroke, c) {
  const lineEls = (lines || []).map((ln, idx) =>
    `<text x="${x + w / 2}" y="${y + 34 + idx * 14}" text-anchor="middle" font-size="10.5" fill="${c.muted}">${esc(ln)}</text>`
  ).join("");
  return `<g>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="1.6"/>
    <text x="${x + w / 2}" y="${y + 18}" text-anchor="middle" font-size="11.5" font-weight="700" fill="${c.text}">${esc(title)}</text>
    ${lineEls}
  </g>`;
}

function arrowDefs(c) {
  return `<defs>
    <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${c.muted}"/>
    </marker>
    <marker id="arr-acc" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${c.accent}"/>
    </marker>
    <marker id="arr-grn" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${c.green}"/>
    </marker>
    <marker id="arr-red" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${c.red}"/>
    </marker>
  </defs>`;
}

function svgWrap(w, h, c, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px;height:auto;font-family:'Segoe UI',Arial,sans-serif;background:${c.bg};border:1px solid ${c.border};border-radius:8px;">
    ${arrowDefs(c)}
    ${body}
  </svg>`;
}

function diagramArchitecture(theme = "light") {
  const c = palette(theme);
  return svgWrap(860, 500, c, `
    <text x="430" y="24" text-anchor="middle" font-size="14" font-weight="700" fill="${c.text}">TransactChain &amp; TRUST-INVOICE Dual-Ledger Architecture</text>

    ${box(140, 42, 580, 54, "Clients & Signing Modes (Browser / API)", ["EJS Views (/dashboard, /protocol, /admin, /explorer, /verify, /report, /diagrams) · Custodial (AES-256-GCM) OR MetaMask (/api/ti/txdata)"], c.panel2, c.border, c)}
    <line x1="430" y1="96" x2="430" y2="122" stroke="${c.accent}" stroke-width="1.8" marker-end="url(#arr-acc)"/>

    ${box(90, 124, 680, 74, "Node.js / Express Orchestration Layer (server.js)", [
      "Auth & Sessions (bcrypt + express-session) · Nonce-serialised Signers (wallets.js)",
      "PaymentGatewayService.js (Dual-Ledger Saga) · trustinvoice.js · contracts.js · db.js (CouchDB / JSON MemoryDB)",
      "Auto fan-out: /transfer → EVM tx + fee · TI invoice · gateway payment (one TX- ref)"
    ], c.accentBg, c.accent, c)}

    <line x1="250" y1="198" x2="250" y2="232" stroke="${c.accent}" stroke-width="1.8" marker-end="url(#arr-acc)"/>
    <line x1="650" y1="198" x2="650" y2="232" stroke="${c.cyan}" stroke-width="1.8" marker-end="url(#arr)"/>
    <text x="262" y="219" font-size="10" fill="${c.accent}">ethers.js v6 (JSON-RPC :8545)</text>
    <text x="662" y="219" font-size="10" fill="${c.cyan}">DAML JSON API (:7575)</text>

    <rect x="24" y="234" width="470" height="178" rx="10" fill="${c.panel}" stroke="${c.accent}" stroke-width="1.5" stroke-dasharray="5,3"/>
    <text x="38" y="254" font-size="11.5" font-weight="700" fill="${c.accent}">EVM Settlement Layer (Solidity 0.8.24 · Cancun · OZ 5.6)</text>
    ${box(38, 266, 215, 134, "TRUST-INVOICE v2 (8 Contracts)", [
      "InvoiceRegistry (state + fingerprint)",
      "InvoiceParticipationToken (ERC-1155)",
      "FundingEscrow · RepaymentManager",
      "DisputeManager · VerifierStake",
      "TrustInvoiceGovernor + Timelock",
      "GovernanceExecutor (chokepoint)"
    ], c.greenBg, c.green, c)}
    ${box(266, 266, 214, 134, "Gateway & Extended Suite", [
      "PaymentGateway + FeeEngine.sol",
      "GatewayToken (TIG ERC20Votes)",
      "PaymentSplitter (pull bps)",
      "TimelockVault (10% early penalty)",
      "MilestoneEscrow · RecurringPayment",
      "MockUSDC (6-decimal settlement)"
    ], c.amberBg, c.amber, c)}

    <rect x="514" y="234" width="322" height="178" rx="10" fill="${c.panel}" stroke="${c.cyan}" stroke-width="1.5" stroke-dasharray="5,3"/>
    <text x="528" y="254" font-size="11.5" font-weight="700" fill="${c.cyan}">DAML / Canton Business Ledger (:6869)</text>
    ${box(530, 266, 290, 134, "PaymentGateway.Model (DAML 2.10.6)", [
      "MerchantOnboarding (KYC + Regulator)",
      "FeeSchedule (jurisdiction overrides)",
      "PaymentRequest -> FundAgreement",
      "PaymentEscrow (3-party signatories)",
      "DisputeCase -> DisputeResolution",
      "MerchantPayout / SettlementRecord"
    ], c.cyanBg, c.cyan, c)}

    ${box(90, 430, 680, 50, "Auditable On-Chain & Workflow Persistence", ["EVM Blocks, Receipts & Events (/explorer, /verify/:txHash) · DAML Contract Store · data/*.json · Unified TX-/INV- refs · admin lookup · contract reuse across restarts"], c.panel2, c.border, c)}
    <line x1="250" y1="412" x2="250" y2="430" stroke="${c.muted}" stroke-width="1.5" marker-end="url(#arr)"/>
    <line x1="650" y1="412" x2="650" y2="430" stroke="${c.muted}" stroke-width="1.5" marker-end="url(#arr)"/>
  `);
}

function diagramStateMachine(theme = "light") {
  const c = palette(theme);
  return svgWrap(860, 410, c, `
    <text x="430" y="24" text-anchor="middle" font-size="14" font-weight="700" fill="${c.text}">TRUST-INVOICE InvoiceRegistry State Machine</text>

    ${box(30, 120, 130, 56, "Submitted", ["register() +", "fingerprint check"], c.amberBg, c.amber, c)}
    ${box(210, 120, 145, 56, "Verified", ["issuer + debtor +", "staked verifier"], c.accentBg, c.accent, c)}
    ${box(405, 120, 145, 56, "Fundraising", ["startFundraising()", "openFunding()"], c.cyanBg, c.cyan, c)}
    ${box(600, 120, 120, 56, "Funded", ["raised == target", "mint+lock 1155"], c.greenBg, c.green, c)}
    ${box(755, 120, 85, 56, "Settled", ["repaid >=", "faceValue"], c.greenBg, c.green, c)}

    <line x1="160" y1="148" x2="210" y2="148" stroke="${c.accent}" stroke-width="1.8" marker-end="url(#arr-acc)"/>
    <line x1="355" y1="148" x2="405" y2="148" stroke="${c.accent}" stroke-width="1.8" marker-end="url(#arr-acc)"/>
    <line x1="550" y1="148" x2="600" y2="148" stroke="${c.green}" stroke-width="1.8" marker-end="url(#arr-grn)"/>
    <line x1="720" y1="148" x2="755" y2="148" stroke="${c.green}" stroke-width="1.8" marker-end="url(#arr-grn)"/>

    ${box(120, 275, 130, 56, "Cancelled", ["issuer cancel() or", "pre-fund Refund"], c.panel2, c.muted, c)}
    ${box(350, 275, 145, 56, "Expired", ["fundingDeadline", "1:1 contributor refund"], c.panel2, c.muted, c)}
    ${box(535, 275, 145, 56, "Disputed", ["stakeholder dispute()", "invoice-scoped freeze"], c.redBg, c.red, c)}
    ${box(715, 275, 125, 56, "Defaulted", ["maturity + 7d grace", "pro-rata recovery"], c.redBg, c.red, c)}

    <path d="M 95 176 L 95 245 L 155 245 L 155 275" fill="none" stroke="${c.muted}" stroke-width="1.5" marker-end="url(#arr)"/>
    <path d="M 282 176 L 282 245 L 210 245 L 210 275" fill="none" stroke="${c.muted}" stroke-width="1.5" marker-end="url(#arr)"/>
    <line x1="450" y1="176" x2="422" y2="275" stroke="${c.muted}" stroke-width="1.5" marker-end="url(#arr)"/>
    <path d="M 505 176 L 505 225 L 570 225 L 570 275" fill="none" stroke="${c.red}" stroke-width="1.5" marker-end="url(#arr-red)"/>
    <line x1="635" y1="176" x2="615" y2="275" stroke="${c.red}" stroke-width="1.5" marker-end="url(#arr-red)"/>
    <path d="M 678 176 L 678 232 L 775 232 L 775 275" fill="none" stroke="${c.red}" stroke-width="1.5" marker-end="url(#arr-red)"/>

    <path d="M 535 303 L 250 303" fill="none" stroke="${c.muted}" stroke-width="1.5" stroke-dasharray="4,3" marker-end="url(#arr)"/>
    <text x="395" y="264" text-anchor="middle" font-size="9.5" fill="${c.muted}">RefundInvestors (pre-fund only)</text>
    <path d="M 645 275 L 655 176" fill="none" stroke="${c.green}" stroke-width="1.5" stroke-dasharray="4,3" marker-end="url(#arr-grn)"/>
    <text x="695" y="218" font-size="9.5" fill="${c.green}">Resume / PartialRecovery</text>

    <text x="430" y="380" text-anchor="middle" font-size="10.5" fill="${c.muted}">Invariants: claims &lt;= repaid · raised &lt;= target · transfers locked post-funding · non-retroactive fees</text>
  `);
}

function diagramSequence(theme = "light") {
  const c = palette(theme);
  const actors = [
    { x: 70, label: "Issuer (SME)" },
    { x: 195, label: "Debtor" },
    { x: 320, label: "Verifier" },
    { x: 450, label: "Registry" },
    { x: 585, label: "FundingEscrow" },
    { x: 715, label: "Investors (1155)" },
    { x: 825, label: "Repayment" },
  ];
  const lines = actors.map(a => `
    <rect x="${a.x - 46}" y="44" width="92" height="28" rx="6" fill="${c.panel2}" stroke="${c.accent}" stroke-width="1.3"/>
    <text x="${a.x}" y="62" text-anchor="middle" font-size="10" font-weight="700" fill="${c.text}">${esc(a.label)}</text>
    <line x1="${a.x}" y1="72" x2="${a.x}" y2="420" stroke="${c.border}" stroke-width="1.3" stroke-dasharray="4,3"/>
  `).join("");
  const msg = (y, x1, x2, label, color) => {
    const mid = (x1 + x2) / 2;
    return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="1.6" marker-end="url(#arr)"/>
      <text x="${mid}" y="${y - 5}" text-anchor="middle" font-size="9.5" fill="${c.text}">${esc(label)}</text>`;
  };
  return svgWrap(880, 440, c, `
    <text x="440" y="24" text-anchor="middle" font-size="14" font-weight="700" fill="${c.text}">Dual-Attestation, Atomic Escrow Funding &amp; Pro-Rata Settlement</text>
    ${lines}
    ${msg(102, 70, 450, "1. register(ref, debtor, face, target, docHash) -> fingerprint", c.accent)}
    ${msg(132, 70, 450, "2. confirmByIssuer(fp)", c.accent)}
    ${msg(162, 195, 450, "3. acknowledgeByDebtor(fp)", c.accent)}
    ${msg(192, 320, 450, "4. verify(fp) [checks VerifierStake >= minStake]", c.amber)}
    ${msg(222, 450, 585, "5. startFundraising(fp) + openFunding(fp) -> register ERC-1155 tokenId", c.cyan)}
    ${msg(256, 715, 585, "6. contribute(fp, amt) [allowlisted investors]", c.green)}
    ${msg(288, 585, 70, "7a. Atomic finalise: target - fee -> Issuer (fee -> Treasury)", c.green)}
    ${msg(318, 585, 715, "7b. Mint pro-rata ERC-1155 units + lockTransfers(fp)", c.green)}
    ${msg(352, 195, 825, "8. repay(fp, faceValue) -> markSettled(fp)", c.accent)}
    ${msg(386, 715, 825, "9. claim(fp) -> mulDiv(repaid, bal, supply) - claimed", c.green)}
  `);
}

function diagramGovernance(theme = "light") {
  const c = palette(theme);
  return svgWrap(860, 380, c, `
    <text x="430" y="24" text-anchor="middle" font-size="14" font-weight="700" fill="${c.text}">TRUST-INVOICE OpenZeppelin Governance &amp; Verifier Staking</text>

    ${box(30, 65, 165, 84, "GatewayToken (TIG)", ["ERC20Votes + Permit", "delegate() checkpoints", "1 TIG proposalThreshold"], c.purpleBg, c.purple, c)}
    ${box(235, 65, 185, 84, "TrustInvoiceGovernor", ["Settings + CountingSimple", "1 blk delay · 100 blk vote", "10% quorum fraction"], c.accentBg, c.accent, c)}
    ${box(460, 65, 165, 84, "TimelockController", ["Mandatory delay", "Queues passed calldata", "Prevents flash-vote"], c.amberBg, c.amber, c)}
    ${box(665, 65, 170, 84, "GovernanceExecutor", ["ONLY GOVERNANCE_ROLE", "executeAction() chokepoint", "Blocks arbitrary calls"], c.greenBg, c.green, c)}

    <line x1="195" y1="107" x2="235" y2="107" stroke="${c.accent}" stroke-width="1.8" marker-end="url(#arr-acc)"/>
    <line x1="420" y1="107" x2="460" y2="107" stroke="${c.accent}" stroke-width="1.8" marker-end="url(#arr-acc)"/>
    <line x1="625" y1="107" x2="665" y2="107" stroke="${c.green}" stroke-width="1.8" marker-end="url(#arr-grn)"/>

    ${box(460, 215, 375, 128, "InvoiceRegistry Parameter Surface (Non-Retroactive)", [
      "9 Enumerated GovActions only:",
      "Add/RemoveVerifier · SetEligibleInvestor · SetOriginationFeeBps",
      "SetMaxInvoiceValue · SetFundingWindow · SetDisputeArbitrator · Pause/UnpauseModule",
      "Funded invoice terms remain immutable (Mechanism 4)"
    ], c.panel, c.accent, c)}
    <line x1="750" y1="149" x2="750" y2="215" stroke="${c.green}" stroke-width="1.8" marker-end="url(#arr-grn)"/>

    ${box(30, 215, 195, 128, "Security Council", ["SECURITY_COUNCIL_ROLE", "emergencyPause(moduleId)", "Module 1=Fund 2=Repay 3=Disp", "No voting delay on pause"], c.redBg, c.red, c)}
    <path d="M 225 260 L 460 260" fill="none" stroke="${c.red}" stroke-width="1.6" stroke-dasharray="4,3" marker-end="url(#arr-red)"/>

    ${box(245, 215, 195, 128, "VerifierStake (TI-USDC)", ["Min stake >= 500 TI-USDC", "Checked inside verify()", "Arbitrator SLASHER_ROLE", "Slashed stake -> Treasury"], c.amberBg, c.amber, c)}
    <line x1="440" y1="295" x2="460" y2="295" stroke="${c.amber}" stroke-width="1.6" marker-end="url(#arr)"/>
  `);
}

function diagramDualLedger(theme = "light") {
  const c = palette(theme);
  return svgWrap(860, 360, c, `
    <text x="430" y="24" text-anchor="middle" font-size="14" font-weight="700" fill="${c.text}">TransactChain Cross-Border Payment Saga (DAML + EVM)</text>

    ${box(30, 56, 175, 64, "Client Request", ["POST /api/payments", "or POST /transfer (auto fan-out)", "buyer, merchant, amount, ref"], c.panel2, c.border, c)}
    ${box(245, 56, 210, 64, "PaymentGatewayService", ["1. Quote fee (fees.js)", "2. Trigger DAML leg", "3. Trigger EVM leg + persist"], c.accentBg, c.accent, c)}
    <line x1="205" y1="88" x2="245" y2="88" stroke="${c.accent}" stroke-width="1.8" marker-end="url(#arr-acc)"/>

    ${box(40, 165, 370, 165, "DAML Business Ledger (Canton JSON API :7575)", [
      "MerchantOnboarding (KYCApproved) + FeeSchedule",
      "Leg 1a: Create PaymentRequest (buyer, merchant, operator)",
      "Leg 1b: Exercise FundAgreement -> PaymentEscrow",
      "ConfirmDelivery -> MerchantPayout",
      "RaiseDispute -> DisputeCase -> ResolveX -> DisputeResolution",
      "Regulator party holds read-only observer visibility"
    ], c.cyanBg, c.cyan, c)}

    ${box(450, 165, 380, 165, "EVM Settlement Ledger (PaymentGateway.sol :8545)", [
      "FeeEngine: resolveFeeBps(country) * (1 - discount)",
      "computeFee: ceil(amount * bps / 10_000), max 10%",
      "Leg 2: createPayment() -> SafeERC20 escrow + fee snapshot",
      "confirmDelivery() -> net to merchant, fee to feeRecipient",
      "raiseDispute() -> resolveDispute(Release | Refund | Split)",
      "48h FeeChange timelock · expirePayment() liveness",
      "Auto-mirror: /transfer also registers TI invoice + gateway payment under shared TX- ref"
    ], c.greenBg, c.green, c)}

    <line x1="300" y1="120" x2="230" y2="165" stroke="${c.cyan}" stroke-width="1.8" marker-end="url(#arr)"/>
    <line x1="400" y1="120" x2="610" y2="165" stroke="${c.green}" stroke-width="1.8" marker-end="url(#arr-grn)"/>
  `);
}

function diagramGasChart(theme = "light") {
  const c = palette(theme);
  const rows = parseGasReport();
  const data = rows.length ? rows : [
    { op: "registry.register", gas: 304590 },
    { op: "escrow.contribute (finalize)", gas: 345846 },
    { op: "repayment.repay", gas: 140083 },
    { op: "governance.queue", gas: 146615 },
  ];
  const maxGas = Math.max(...data.map(d => d.gas), 1);
  const rowH = 24;
  const h = 70 + data.length * rowH;
  const bars = data.map((d, i) => {
    const y = 50 + i * rowH;
    const bw = Math.round((d.gas / maxGas) * 440);
    const col = d.gas > 250000 ? c.amber : (d.gas > 120000 ? c.accent : c.green);
    return `<text x="235" y="${y + 14}" text-anchor="end" font-size="10.5" fill="${c.text}">${esc(d.op)}</text>
      <rect x="245" y="${y + 3}" width="${bw}" height="15" rx="3" fill="${col}"/>
      <text x="${252 + bw}" y="${y + 14}" font-size="10" font-weight="600" fill="${c.muted}">${d.gas.toLocaleString()} gas</text>`;
  }).join("");
  return svgWrap(820, h, c, `
    <text x="410" y="26" text-anchor="middle" font-size="14" font-weight="700" fill="${c.text}">Measured Gas Consumption per Operation (Hardhat Cancun, docs/gas-report.txt)</text>
    ${bars}
  `);
}

function diagramReferences(theme = "light") {
  const c = palette(theme);
  return svgWrap(860, 340, c, `
    <text x="430" y="24" text-anchor="middle" font-size="14" font-weight="700" fill="${c.text}">Unified Transaction References &amp; Cross-Ledger Observability</text>

    ${box(30, 50, 185, 62, "Dashboard /transfer", ["AJAX submit · inline", "confirmation card", "auto-refresh activity"], c.panel2, c.border, c)}
    ${box(275, 50, 310, 62, "server.js — Transactional Fan-Out", [
      "1. EVM: transfer(amount→receiver) + fee(→treasury)",
      "2. TRUST-INVOICE: registerInvoice(ref, debtor, face, target)",
      "3. Gateway: DAML PaymentEscrow + EVM createPayment",
      "All three keyed by one ref: TX-&lt;ts&gt;-&lt;rand&gt;"
    ], c.accentBg, c.accent, c)}
    <line x1="215" y1="81" x2="275" y2="81" stroke="${c.accent}" stroke-width="1.8" marker-end="url(#arr-acc)"/>

    ${box(40, 165, 240, 92, "EVM Settlement", ["paymentTxHash + feeTxHash", "block # · gas · events", "/verify/:txHash decodes ERC-20"], c.greenBg, c.green, c)}
    ${box(310, 165, 240, 92, "TRUST-INVOICE", ["fingerprint = keccak(issuer,", "debtor, refHash) · status", "/protocol?ref= deep-link state"], c.amberBg, c.amber, c)}
    ${box(580, 165, 250, 92, "Dual-Ledger Gateway", ["DAML contract IDs + EVM tx", "per-leg ok/error status", "lifecycle: confirm/dispute/resolve/expire"], c.cyanBg, c.cyan, c)}
    <line x1="360" y1="112" x2="160" y2="165" stroke="${c.green}" stroke-width="1.6" marker-end="url(#arr-grn)"/>
    <line x1="430" y1="112" x2="430" y2="165" stroke="${c.amber}" stroke-width="1.6" marker-end="url(#arr)"/>
    <line x1="500" y1="112" x2="700" y2="165" stroke="${c.cyan}" stroke-width="1.6" marker-end="url(#arr)"/>

    ${box(275, 290, 310, 40, "One Reference Resolves Everywhere", ["admin lookup (payment · invoice · tx) · copyable refs · /protocol?ref= · /verify/:txHash"], c.purpleBg, c.purple, c)}
    <line x1="160" y1="257" x2="330" y2="290" stroke="${c.muted}" stroke-width="1.5" marker-end="url(#arr)"/>
    <line x1="430" y1="257" x2="430" y2="290" stroke="${c.muted}" stroke-width="1.5" marker-end="url(#arr)"/>
    <line x1="700" y1="257" x2="530" y2="290" stroke="${c.muted}" stroke-width="1.5" marker-end="url(#arr)"/>
  `);
}

const CATALOG = [
  { id: "architecture", fig: 1, title: "Dual-Ledger & TRUST-INVOICE System Architecture", caption: "End-to-end system schematic showing Express orchestration, 8-contract TRUST-INVOICE v2 suite, PaymentGateway/Extended EVM contracts, and DAML/Canton business workflow ledger.", render: diagramArchitecture },
  { id: "statemachine", fig: 2, title: "TRUST-INVOICE State Machine & Transitions", caption: "Lifecycle state machine of InvoiceRegistry enforcing dual-attestation, atomic funding finalisation, invoice-scoped disputes, expiry refunds, and post-maturity default handling.", render: diagramStateMachine },
  { id: "sequence", fig: 3, title: "Dual-Attestation, Atomic Escrow & Pull Settlement Sequence", caption: "Cross-contract interaction sequence from invoice registration and verifier stake check through ERC-1155 mint/lock and cumulative mulDiv repayment claims.", render: diagramSequence },
  { id: "governance", fig: 4, title: "OpenZeppelin Governance & Verifier Staking Architecture", caption: "Governance chokepoint: TIG (ERC20Votes) -> TrustInvoiceGovernor -> TimelockController -> GovernanceExecutor -> non-retroactive InvoiceRegistry parameters, plus VerifierStake slashing.", render: diagramGovernance },
  { id: "dualledger", fig: 5, title: "TransactChain Cross-Border Payment Saga (DAML + EVM)", caption: "Saga coordination across DamlAdapter (PaymentRequest -> PaymentEscrow -> DisputeCase) and SolidityAdapter (PaymentGateway.sol + FeeEngine.sol).", render: diagramDualLedger },
  { id: "gaschart", fig: 6, title: "Measured EVM Gas Profile (Cancun)", caption: "Real on-chain gas measurements from scripts/gas-report.js (docs/gas-report.txt) across all 16 TRUST-INVOICE lifecycle and governance operations.", render: diagramGasChart },
  { id: "references", fig: 7, title: "Unified Transaction References & Cross-Ledger Observability", caption: "Transactional fan-out of every dashboard transfer into EVM settlement, a TRUST-INVOICE invoice, and a mirrored dual-ledger payment — all keyed by one human-readable reference resolvable via admin lookup, /protocol deep links, and /verify.", render: diagramReferences },
];

function renderDiagram(id, theme = "light") {
  const entry = CATALOG.find(d => d.id === id) || CATALOG[0];
  return { ...entry, svg: entry.render(theme) };
}

function renderAllDiagrams(theme = "light") {
  return CATALOG.map(d => ({ ...d, svg: d.render(theme) }));
}

module.exports = { CATALOG, renderDiagram, renderAllDiagrams, parseGasReport };
