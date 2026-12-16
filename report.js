/**
 * Protocol report generator — assembles live on-chain evidence + test
 * results + architecture description into the COMP0163 report structure.
 * Nothing here is fabricated: contract addresses/code sizes come from the
 * chain, test counts are parsed from docs/test-results.txt (produced by
 * `npx hardhat test > docs/test-results.txt`).
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const CONTRACTS = [
  ["InvoiceRegistry", "TI_REGISTRY", "Invoice lifecycle state machine, dual-attestation verification, unique receivable fingerprints, governance parameter surface"],
  ["InvoiceParticipationToken", "TI_PARTICIPATION", "ERC-1155 fractional participation units; mint on funding, transfer lock, manager-only burn"],
  ["FundingEscrow", "TI_ESCROW", "Investor contributions, overfund prevention, atomic finalisation, expiry refunds, fee snapshot release"],
  ["RepaymentManager", "TI_REPAYMENT", "Debtor repayment, cumulative pro-rata pull claims, partial recovery, default declaration"],
  ["DisputeManager", "TI_DISPUTES", "Evidence-hash disputes, invoice-scoped suspension, arbitrator resolution (resume/refund/partial)"],
  ["GovernanceExecutor", "TI_GOVERNANCE", "Sole GOVERNANCE_ROLE holder; executes enumerated actions only via TimelockController; council emergency pause"],
  ["TrustInvoiceGovernor", "TI_GOVERNOR", "OpenZeppelin Governor stack: TIG-weighted votes, quorum, timelocked execution"],
  ["TimelockController", "TI_TIMELOCK", "OZ timelock enforcing delay between passed vote and execution"],
  ["VerifierStake", "TI_VERIFIER_STAKE", "Skin-in-the-game staking for verifiers; arbitrator/governance slash on false attestation"],
  ["GatewayToken", "TI_GOV_TOKEN", "ERC-20Votes governance token with permit and supply cap"],
  ["MockUSDC", "TI_USDC", "6-decimal mock stablecoin used for all settlement legs"],
];

function parseTestResults() {
  try {
    const txt = fs.readFileSync(path.join(__dirname, "docs", "test-results.txt"), "utf8");
    const passing = (txt.match(/(\d+) passing/g) || []).reduce((a, m) => a + parseInt(m), 0);
    const failing = (txt.match(/(\d+) failing/g) || []).reduce((a, m) => a + parseInt(m), 0);
    return { passing, failing, raw: txt };
  } catch {
    return { passing: null, failing: null, raw: null };
  }
}

async function gather() {
  const provider = new ethers.JsonRpcProvider(process.env.EVM_RPC_URL || "http://127.0.0.1:8545");
  const network = await provider.getNetwork().catch(() => null);
  const block = await provider.getBlockNumber().catch(() => null);

  const contracts = [];
  for (const [name, envKey, desc] of CONTRACTS) {
    const addr = process.env[envKey];
    let codeSize = null;
    if (addr) {
      try { codeSize = (await provider.getCode(addr)).length; } catch { /* ignore */ }
    }
    contracts.push({ name, address: addr || null, codeSize, description: desc });
  }

  return {
    chainId: network ? network.chainId.toString() : null,
    rpcUrl: process.env.EVM_RPC_URL || "http://127.0.0.1:8545",
    block,
    contracts,
    tests: parseTestResults(),
    generatedAt: new Date().toISOString(),
  };
}

/** COMP0163-mapped report sections (auto-filled where data exists). */
function sections(data) {
  const t = data.tests;
  return {
    background: {
      title: "1. Background and Motivation",
      body: `SME working-capital constraints arise because invoice payment lags production cost. TRUST-INVOICE converts verified receivables into fractional ERC-1155 participation instruments, combining dual-attestation verification, unique receivable fingerprinting, restricted fractional tokenisation and dispute-aware settlement. The design explicitly rejects the assumption that immutability implies truthfulness — verification is institutional (authorised verifier + debtor acknowledgement), while settlement is programmable.`,
    },
    design: {
      title: "2. Protocol Design",
      participants: ["Invoice issuer (SME)", "Debtor", "Authorised verifier", "Allowlisted investors", "Governance (GT token + security council)"],
      components: ["InvoiceRegistry — lifecycle + attestations + fingerprint + optional verifier-stake gate", "InvoiceParticipationToken — ERC-1155 claims", "FundingEscrow — contributions + atomic release", "RepaymentManager — pull-based pro-rata settlement", "DisputeManager — evidence disputes + arbitration", "VerifierStake — slashing for false attestations", "TrustInvoiceGovernor + TimelockController + GovernanceExecutor — OZ governance stack"],
      mechanisms: [
        "Dual-attestation: issuer confirm + debtor ack + verifier approval before financing",
        "Unique fingerprint keccak256(issuer,debtor,ref) rejects intra-protocol duplicates",
        "Invoice-level dispute isolation — no global circuit breaker for disputes",
        "Immutable funding terms — fee/target/maturity snapshotted at registration",
        "Evidence-based trust — no reputation scores; authorised attestations only",
        "Unified reference fan-out — every transfer auto-registers a TI invoice and mirrors a dual-ledger payment under one TX- ref",
        "Cross-ledger observability — admin lookup correlates payment UUIDs, invoice refs, fingerprints and tx hashes; /protocol?ref= deep links",
      ],
      revenue: "Origination fee snapshotted per invoice (default 200 bps), paid from financing target to treasury at finalisation; disclosed before participation and immutable thereafter.",
    },
    chain: {
      title: "3. Choice of Blockchain",
      body: `Ethereum-compatible EVM selected for programmable escrow, ERC-1155 multi-invoice participation tokens, public auditability and wallet-based participation. Local Hardhat node (chainId ${data.chainId || "31337"}) hosts the prototype; identical bytecode deploys to Sepolia/mainnet. Invoice documents remain off-chain — only keccak256 commitments are recorded.`,
    },
    governance: {
      title: "4. Protocol Governance",
      body: `Governance uses the OpenZeppelin stack: TrustInvoiceGovernor (GovernorSettings + GovernorCountingSimple + GovernorVotes on the TIG ERC20Votes token + GovernorVotesQuorumFraction + GovernorTimelockControl) and TimelockController. Proposals target only GovernanceExecutor.executeAction — the sole GOVERNANCE_ROLE holder — so governance can change enumerated operational parameters but can never rewrite funded invoice terms, entitlements, or investor balances (Mechanism 4). The deployer retains no GOVERNANCE_ROLE. SECURITY_COUNCIL_ROLE on the executor provides emergency module pause with evented review. VerifierStake adds skin-in-the-game: verifiers must maintain a minimum stablecoin stake or verify() reverts; the arbitrator can slash on proven false attestation.`,
    },
    testing: {
      title: "5. Testing",
      passing: t.passing,
      failing: t.failing,
      evidenceFile: "docs/test-results.txt",
      cases: [
        "Registration + duplicate fingerprint rejection + invalid-term rejection",
        "Dual-attestation gate (missing issuer/debtor/verifier each fails)",
        "Multi-investor funding, overfund prevention, non-allowlisted rejection",
        "Funding expiry → 1:1 refunds; ERC-1155 pro-rata mint; post-funding transfer lock",
        "Proportional repayment (40/60 → 4000/6000 of 10000), double-claim prevention",
        "Partial recovery distribution; default declaration after maturity+grace",
        "Dispute suspension of repay/claim; arbitrator-only resolution; pre-funding refund",
        "Governance quorum/timelock enforcement; non-retroactive fee snapshot",
        "Unauthorised admin/module/minter/burner/arbitrator rejections",
        "Invariants: claims ≤ recovered, contributions ≤ target, no settle pre-conditions",
        "Adversarial suite: randomized contribution/repayment properties, boundary probing, refund-recontribute, stake edge cases, role-bypass attempts, dust-griefing",
      ],
    },
    implementation: {
      title: "6. Code Implementation",
      contracts: data.contracts,
      commands: [
        "npm install",
        "npx hardhat compile",
        "npx hardhat test",
        "npx hardhat run scripts/deploy-trustinvoice.js --network localhost",
        "npx hardhat run scripts/seed-ti-demo.js --network localhost   # bootstrap allowlist/stake via governance",
        "npm run dev  →  one-command bootstrap: chain + deploy + DAML parties + app (reuses live deployments)",
        "node server.js  →  http://localhost:3000/protocol",
      ],
    },
    mapping: {
      title: "Feature → Report-section mapping",
      rows: [
        ["Background/motivation", "Invoice financing liquidity gap; dual-attestation addresses Pang et al. traceability limits"],
        ["Protocol design", "6-contract suite; state machine SUBMITTED→…→SETTLED + CANCELLED/EXPIRED/DISPUTED/DEFAULTED"],
        ["Choice of blockchain", "EVM + Solidity 0.8.24 + OpenZeppelin 5.6; ERC-1155 participation; local Hardhat"],
        ["Governance", "OZ Governor + TimelockController + executor chokepoint + council pause; verifier staking/slashing"],
        ["Testing", `${t.passing ?? "?"} Hardhat tests incl. invariants + seeded adversarial/property suite; docs/test-results.txt`],
        ["Implementation", "contracts/trustinvoice/*.sol, test/TrustInvoice*.test.js, scripts/deploy+seed, /protocol console with custodial + MetaMask modes, admin ledger + unified TX-/INV- references"],
      ],
    },
  };
}

module.exports = { gather, sections, parseTestResults };
