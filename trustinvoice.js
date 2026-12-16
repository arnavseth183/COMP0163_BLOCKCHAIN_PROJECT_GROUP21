/**
 * TRUST-INVOICE client — wraps the six deployed protocol contracts.
 * User-signed writes go through wallets.contractCall (per-user nonce queue);
 * admin/relayer writes (verifier ops, allowlist) use the relayer key since
 * the deployer holds DEFAULT_ADMIN/GOVERNANCE_ROLE on the registry.
 */
const { ethers } = require("ethers");
const wallets = require("./wallets");

const A = {
  usdc: process.env.TI_USDC,
  govToken: process.env.TI_GOV_TOKEN,
  registry: process.env.TI_REGISTRY,
  participation: process.env.TI_PARTICIPATION,
  escrow: process.env.TI_ESCROW,
  repayment: process.env.TI_REPAYMENT,
  disputes: process.env.TI_DISPUTES,
  governance: process.env.TI_GOVERNANCE,   // GovernanceExecutor (timelock-gated)
  governor: process.env.TI_GOVERNOR,       // TrustInvoiceGovernor (OZ stack)
  timelock: process.env.TI_TIMELOCK,
  vstake: process.env.TI_VERIFIER_STAKE,
};

const GT_ABI = [
  "function transfer(address,uint256) returns (bool)",
  "function delegate(address) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
];

const STAKE_ABI = [
  "function stake(uint256,address)",
  "function unstake(uint256)",
  "function slash(address,uint256,bytes32)",
  "function stakeOf(address) view returns (uint256)",
  "function minimumStake() view returns (uint256)",
];

const USDC_ABI = [
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function transfer(address,uint256) returns (bool)",
];

const REGISTRY_ABI = [
  "function register(string,address,uint256,uint256,uint64,bytes32) returns (bytes32)",
  "function confirmByIssuer(bytes32)",
  "function acknowledgeByDebtor(bytes32)",
  "function verify(bytes32)",
  "function startFundraising(bytes32)",
  "function cancel(bytes32)",
  "function computeFingerprint(address,address,string) view returns (bytes32)",
  "function invoiceTerms(bytes32) view returns (address,address,uint256,uint256,uint256,uint64,uint64,uint8,uint256)",
  "function isEligibleInvestor(address) view returns (bool)",
  "function applyGovernance(uint8,bytes)",
  "function disputeArbitrator() view returns (address)",
  "function originationFeeBps() view returns (uint16)",
  "function fundingWindow() view returns (uint64)",
  "event InvoiceRegistered(bytes32 indexed fingerprint, address indexed issuer, address indexed debtor, uint256 faceValue, uint256 financingTarget, uint64 maturity, bytes32 docHash)",
];

const ESCROW_ABI = [
  "function openFunding(bytes32)",
  "function contribute(bytes32,uint256)",
  "function claimExpiryRefund(bytes32)",
  "function fundingOf(bytes32) view returns (uint256,uint256,uint64,bool,bool)",
  "function contributionOf(bytes32,address) view returns (uint256)",
];

const REPAYMENT_ABI = [
  "function repay(bytes32,uint256)",
  "function claim(bytes32)",
  "function declareDefault(bytes32)",
  "function repaid(bytes32) view returns (uint256)",
  "function claimed(bytes32,address) view returns (uint256)",
];

const DISPUTES_ABI = [
  "function raiseDispute(bytes32,bytes32)",
  "function resolveDispute(bytes32,uint8,uint256)",
  "function getDispute(bytes32) view returns (bytes32,address,uint64,bool,uint8,uint8)",
];

const TOKEN_ABI = [
  "function balanceOf(address,uint256) view returns (uint256)",
  "function tokenIdOf(bytes32) view returns (uint256)",
];

// OZ Governor stack: propose → castVote → queue → (timelock) → execute.
// Proposal metadata is cached server-side so queue/execute can rebuild the
// exact (targets, values, calldatas, descriptionHash) tuple.
const GOV_ABI = [
  "function propose(address[],uint256[],bytes[],string) returns (uint256)",
  "function castVote(uint256,uint8) returns (uint256)",
  "function queue(address[],uint256[],bytes[],bytes32) returns (uint256)",
  "function execute(address[],uint256[],bytes[],bytes32) returns (uint256)",
  "function cancel(address[],uint256[],bytes[],bytes32)",
  "function state(uint256) view returns (uint8)",
  "function votingPeriod() view returns (uint256)",
  "function votingDelay() view returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  "function quorum(uint256) view returns (uint256)",
  "function clock() view returns (uint48)",
  "event ProposalCreated(uint256 proposalId,address proposer,address[] targets,uint256[] values,string[] signatures,bytes[] calldatas,uint256 voteStart,uint256 voteEnd,string description)",
];
const EXECUTOR_ABI = ["function executeAction(uint8,bytes)"];
const _proposals = new Map(); // proposalId -> {targets,values,calldatas,descHash,desc}

const STATUS = ["None","Submitted","Verified","Fundraising","Funded","Settled","Cancelled","Expired","Disputed","Defaulted"];
const ACTIONS = ["AddVerifier","RemoveVerifier","SetEligibleInvestor","SetOriginationFeeBps","SetMaxInvoiceValue","SetFundingWindow","SetDisputeArbitrator","PauseModule","UnpauseModule"];

function isConfigured() {
  return Boolean(A.usdc && A.registry && A.participation && A.escrow && A.repayment && A.disputes && A.governance);
}
function units(n) { return ethers.parseUnits(String(n), 6); }

// ---- relayer (admin) client ----
// On the local Hardhat network the deployer (account0) holds DEFAULT_ADMIN +
// GOVERNANCE_ROLE. The dispute arbitrator is a SEPARATE role (account1) —
// separation of duties. ARBITRATOR_PRIVATE_KEY falls back to the well-known
// Hardhat test key for local development only.
const HARDHAT_ARB_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
let _relayer = null, _arb = null, _provider = null;
function provider() {
  if (!_provider) _provider = new ethers.JsonRpcProvider(process.env.EVM_RPC_URL || "http://127.0.0.1:8545");
  return _provider;
}
async function relayer() {
  if (!_relayer) _relayer = new ethers.Wallet(process.env.RELAYER_PRIVATE_KEY, provider());
  return _relayer;
}
async function arbitrator() {
  if (!_arb) _arb = new ethers.Wallet(process.env.ARBITRATOR_PRIVATE_KEY || HARDHAT_ARB_KEY, provider());
  return _arb;
}
const _nonceQueues = new Map(); // signer address -> Promise chain
function _serialize(address, job) {
  const prev = _nonceQueues.get(address) || Promise.resolve();
  const next = prev.then(job, job);
  _nonceQueues.set(address, next.catch(() => {}));
  return next;
}

async function adminCall(address, abi, method, args = [], signer = "relayer") {
  const w = signer === "arb" ? await arbitrator() : await relayer();
  return _serialize(w.address, async () => {
    const c = new ethers.Contract(address, abi, w);
    let nonce = await provider().getTransactionCount(w.address, "pending");
    for (let i = 0; i < 3; i++) {
      try {
        const tx = await c[method](...args, { nonce });
        nonce += 1;
        return (await tx.wait()).hash;
      } catch (e) {
        const msg = String(e?.message || "");
        if (e.code === "NONCE_EXPIRED" || /nonce/i.test(msg)) {
          nonce = await provider().getTransactionCount(w.address, "pending");
          continue;
        }
        throw e;
      }
    }
    throw new Error("nonce retries exhausted");
  });
}

async function approveUsdc(user, spender) {
  return wallets.contractCall(user, A.usdc, USDC_ABI, "approve", [spender, ethers.MaxUint256]);
}

// ---- registry lifecycle (user-signed where the user is the party) ----
async function registerInvoice(user, { ref, debtor, faceValue, financingTarget, maturityTs, docHash }) {
  return wallets.contractCall(user, A.registry, REGISTRY_ABI, "register",
    [ref, debtor, units(faceValue), units(financingTarget), BigInt(maturityTs), docHash || ethers.id("doc-" + ref)]);
}
async function confirmIssuer(user, fp) { return wallets.contractCall(user, A.registry, REGISTRY_ABI, "confirmByIssuer", [fp]); }
async function ackDebtor(user, fp) { return wallets.contractCall(user, A.registry, REGISTRY_ABI, "acknowledgeByDebtor", [fp]); }
async function startFundraising(fp) { return adminCall(A.registry, REGISTRY_ABI, "startFundraising", [fp]); }
async function verifyInvoice(fp) { return adminCall(A.registry, REGISTRY_ABI, "verify", [fp]); } // verifier service = relayer
async function openFunding(fp) { return adminCall(A.escrow, ESCROW_ABI, "openFunding", [fp]); }
async function cancelInvoice(user, fp) { return wallets.contractCall(user, A.registry, REGISTRY_ABI, "cancel", [fp]); }

// ---- funding ----
async function contribute(user, fp, amount) {
  await approveUsdc(user, A.escrow);
  return wallets.contractCall(user, A.escrow, ESCROW_ABI, "contribute", [fp, units(amount)]);
}
async function claimExpiryRefund(fp) { return adminCall(A.escrow, ESCROW_ABI, "claimExpiryRefund", [fp]); }

// ---- repayment / claims ----
async function repay(user, fp, amount) {
  await approveUsdc(user, A.repayment);
  return wallets.contractCall(user, A.repayment, REPAYMENT_ABI, "repay", [fp, units(amount)]);
}
async function claim(user, fp) { return wallets.contractCall(user, A.repayment, REPAYMENT_ABI, "claim", [fp]); }
async function declareDefault(fp) { return adminCall(A.repayment, REPAYMENT_ABI, "declareDefault", [fp]); }

// ---- disputes ----
async function raiseDispute(user, fp, evidenceHash) {
  return wallets.contractCall(user, A.disputes, DISPUTES_ABI, "raiseDispute", [fp, evidenceHash || ethers.id("ev-" + fp)]);
}
async function resolveDispute(resolution, fp, recoveryAmount = 0) {
  // Signed by the arbitrator key — a role SEPARATE from admin (deployer).
  return adminCall(A.disputes, DISPUTES_ABI, "resolveDispute", [fp, resolution, units(recoveryAmount)], "arb");
}

// ---- governance (OZ Governor + TimelockController + GovernanceExecutor) ----
const _execIface = new ethers.Interface(EXECUTOR_ABI);
const GOV_STATE = ["Pending","Active","Canceled","Defeated","Succeeded","Queued","Expired","Executed"];

/// Build the executor calldata for a registry GovAction.
function _actionCalldata(action, paramsHex) {
  return _execIface.encodeFunctionData("executeAction", [action, paramsHex]);
}

/// Propose a registry governance action. Returns the proposalId (bytes32-as-decimal string).
async function proposeGov(user, action, paramsHex = "0x") {
  const targets = [A.governance];
  const values = [0];
  const calldatas = [_actionCalldata(action, paramsHex)];
  const desc = `TI gov action ${action} by ${user.email || user.walletAddress}`;
  const descHash = ethers.keccak256(ethers.toUtf8Bytes(desc));
  const tx = await wallets.contractCall(user, A.governor, GOV_ABI, "propose", [targets, values, calldatas, desc]);
  // recover proposalId from the ProposalCreated event in the receipt
  const receipt = await provider().getTransactionReceipt(tx);
  const govIface = new ethers.Interface(GOV_ABI);
  for (const log of receipt.logs) {
    try {
      const parsed = govIface.parseLog(log);
      if (parsed && parsed.name === "ProposalCreated") {
        const pid = (parsed.args.proposalId ?? parsed.args[0]).toString();
        _proposals.set(pid, { targets, values, calldatas, descHash, desc });
        return { txHash: tx, proposalId: pid };
      }
    } catch { /* not our event */ }
  }
  throw new Error("ProposalCreated event not found");
}

async function voteGov(user, proposalId, support = true) {
  return wallets.contractCall(user, A.governor, GOV_ABI, "castVote", [BigInt(proposalId), support ? 1 : 0]);
}
async function queueGov(user, proposalId) {
  const p = _proposals.get(String(proposalId));
  if (!p) throw new Error("unknown proposal — server restarted? re-propose");
  return wallets.contractCall(user, A.governor, GOV_ABI, "queue", [p.targets, p.values, p.calldatas, p.descHash]);
}
async function executeGov(proposalId) {
  const p = _proposals.get(String(proposalId));
  if (!p) throw new Error("unknown proposal — server restarted? re-propose");
  // permissionless after timelock — relayer executes
  return adminCall(A.governor, GOV_ABI, "execute", [p.targets, p.values, p.calldatas, p.descHash]);
}
async function proposalState(proposalId) {
  const s = await wallets.viewCall(A.governor, GOV_ABI, "state", [BigInt(proposalId)]);
  return { stateId: Number(s), state: GOV_STATE[Number(s)] ?? String(s) };
}
async function proposalParams() {
  const [vp, vd, th] = await Promise.all([
    wallets.viewCall(A.governor, GOV_ABI, "votingPeriod"),
    wallets.viewCall(A.governor, GOV_ABI, "votingDelay"),
    wallets.viewCall(A.governor, GOV_ABI, "proposalThreshold"),
  ]);
  return { votingPeriod: vp.toString(), votingDelay: vd.toString(), proposalThreshold: ethers.formatEther(th) };
}

// ---- admin helpers ----
// NOTE: registry.GOVERNANCE_ROLE is held ONLY by GovernanceExecutor, so all
// parameter changes must flow through propose → vote → queue → timelock →
// execute. These helpers submit governance proposals on behalf of the
// relayer (deployer, who holds all delegated TIG for the local demo).

async function _relayerGovTx(method, args) {
  const w = await relayer();
  return _serialize(w.address, async () => {
    const c = new ethers.Contract(A.governor, GOV_ABI, w);
    let nonce = await provider().getTransactionCount(w.address, "pending");
    for (let i = 0; i < 3; i++) {
      try {
        const tx = await c[method](...args, { nonce });
        nonce += 1;
        return tx.wait().then((r) => ({ hash: r.hash, receipt: r }));
      } catch (e) {
        const msg = String(e?.message || "");
        if (e.code === "NONCE_EXPIRED" || /nonce/i.test(msg)) {
          nonce = await provider().getTransactionCount(w.address, "pending");
          continue;
        }
        throw e;
      }
    }
    throw new Error("nonce retries exhausted");
  });
}

function _extractProposalId(receipt) {
  const govIface = new ethers.Interface(GOV_ABI);
  for (const log of receipt.logs) {
    try {
      const parsed = govIface.parseLog(log);
      if (parsed && parsed.name === "ProposalCreated") return (parsed.args.proposalId ?? parsed.args[0]).toString();
    } catch { /* not our event */ }
  }
  return null;
}

/// Submit a governance proposal as the relayer. Returns { txHash, proposalId }.
async function adminProposeGov(action, paramsHex = "0x") {
  const targets = [A.governance];
  const values = [0];
  const calldatas = [_actionCalldata(action, paramsHex)];
  const desc = `TI gov action ${action} (relayer)`;
  const descHash = ethers.keccak256(ethers.toUtf8Bytes(desc));
  const { hash, receipt } = await _relayerGovTx("propose", [targets, values, calldatas, desc]);
  const proposalId = _extractProposalId(receipt);
  if (proposalId) _proposals.set(proposalId, { targets, values, calldatas, descHash, desc });
  return { txHash: hash, proposalId };
}

async function adminVoteGov(proposalId, support = true) {
  const { hash } = await _relayerGovTx("castVote", [BigInt(proposalId), support ? 1 : 0]);
  return hash;
}
async function adminQueueGov(proposalId) {
  const p = _proposals.get(String(proposalId));
  if (!p) throw new Error("unknown proposal");
  const { hash } = await _relayerGovTx("queue", [p.targets, p.values, p.calldatas, p.descHash]);
  return hash;
}
async function adminExecuteGov(proposalId) {
  const p = _proposals.get(String(proposalId));
  if (!p) throw new Error("unknown proposal");
  const { hash } = await _relayerGovTx("execute", [p.targets, p.values, p.calldatas, p.descHash]);
  return hash;
}

/// Full relayer-driven governance cycle (propose→vote→queue→warp-free wait is
/// NOT possible on a real chain; on local Hardhat the timelock still applies).
/// Use the stepwise helpers above, or seed-ti-demo.js for cheats.
async function allowInvestor(address_, allowed = true) {
  const params = ethers.AbiCoder.defaultAbiCoder().encode(["address", "bool"], [address_, allowed]);
  return adminProposeGov(2, params); // SetEligibleInvestor
}
async function grantVerifier(address_) {
  const params = ethers.AbiCoder.defaultAbiCoder().encode(["address"], [address_]);
  return adminProposeGov(0, params); // AddVerifier
}
/// Faucet: send GT to a user wallet (relayer holds the supply on local demo).
async function fundUserGt(user, amount) {
  const w = await relayer();
  return _serialize(w.address, async () => {
    const c = new ethers.Contract(A.govToken, GT_ABI, w);
    let nonce = await provider().getTransactionCount(w.address, "pending");
    const tx = await c.transfer(user.walletAddress, ethers.parseEther(String(amount)), { nonce });
    return (await tx.wait()).hash;
  });
}
/// User delegates their GT to themselves so votes count.
async function selfDelegate(user) {
  return wallets.contractCall(user, A.govToken, GT_ABI, "delegate", [user.walletAddress]);
}
/// Stake TI-USDC as a verifier (skin-in-the-game for verify()).
async function stakeVerifier(user, amount) {
  await approveUsdc(user, A.vstake);
  return wallets.contractCall(user, A.vstake, STAKE_ABI, "stake", [units(amount), user.walletAddress]);
}
async function unstakeVerifier(user, amount) {
  return wallets.contractCall(user, A.vstake, STAKE_ABI, "unstake", [units(amount)]);
}
async function verifierStakeOf(addr) {
  return wallets.viewCall(A.vstake, STAKE_ABI, "stakeOf", [addr]);
}

async function fundUserTiUsdc(user, amount) {
  const w = await relayer();
  return _serialize(w.address, async () => {
    const c = new ethers.Contract(A.usdc, USDC_ABI, w);
    let nonce = await provider().getTransactionCount(w.address, "pending");
    for (let i = 0; i < 3; i++) {
      try {
        const tx = await c.transfer(user.walletAddress, units(amount), { nonce });
        nonce += 1;
        return (await tx.wait()).hash;
      } catch (e) {
        const msg = String(e?.message || "");
        if (e.code === "NONCE_EXPIRED" || /nonce/i.test(msg)) {
          nonce = await provider().getTransactionCount(w.address, "pending");
          continue;
        }
        throw e;
      }
    }
    throw new Error("nonce retries exhausted");
  });
}

// ---- views ----
async function invoiceView(fp) {
  const t = await wallets.viewCall(A.registry, REGISTRY_ABI, "invoiceTerms", [fp]);
  return {
    issuer: t[0], debtor: t[1], faceValue: ethers.formatUnits(t[2], 6),
    financingTarget: ethers.formatUnits(t[3], 6), originationFee: ethers.formatUnits(t[4], 6),
    maturity: Number(t[5]), fundingDeadline: Number(t[6]), status: STATUS[Number(t[7])],
    statusId: Number(t[7]), recoveryCap: ethers.formatUnits(t[8], 6),
  };
}
async function fundingView(fp) {
  const f = await wallets.viewCall(A.escrow, ESCROW_ABI, "fundingOf", [fp]);
  return { target: ethers.formatUnits(f[0], 6), raised: ethers.formatUnits(f[1], 6), deadline: Number(f[2]), finalized: f[3], refunded: f[4] };
}
async function participationBalance(user, fp) {
  const tokenId = await wallets.viewCall(A.participation, TOKEN_ABI, "tokenIdOf", [fp]);
  if (tokenId === 0n) return "0";
  const bal = await wallets.viewCall(A.participation, TOKEN_ABI, "balanceOf", [user.walletAddress, tokenId]);
  return ethers.formatUnits(bal, 6);
}
async function tiBalance(user) {
  const b = await wallets.viewCall(A.usdc, USDC_ABI, "balanceOf", [user.walletAddress]);
  return { raw: b.toString(), formatted: ethers.formatUnits(b, 6) };
}
async function repaidView(fp) {
  const r = await wallets.viewCall(A.repayment, REPAYMENT_ABI, "repaid", [fp]);
  return ethers.formatUnits(r, 6);
}
async function claimedView(fp, addr) {
  const c = await wallets.viewCall(A.repayment, REPAYMENT_ABI, "claimed", [fp, addr]);
  return ethers.formatUnits(c, 6);
}
async function disputeView(fp) {
  const d = await wallets.viewCall(A.disputes, DISPUTES_ABI, "getDispute", [fp]);
  return { evidenceHash: d[0], raisedBy: d[1], raisedAt: Number(d[2]), resolved: d[3], resolution: Number(d[4]), prevStatus: STATUS[Number(d[5])] };
}

/** Query all InvoiceRegistered events from chain and enrich with live state. */
async function listInvoices() {
  if (!isConfigured()) return [];
  const reg = new ethers.Contract(A.registry, REGISTRY_ABI, provider());
  const events = await reg.queryFilter(reg.filters.InvoiceRegistered(), 0, "latest");
  const iface = new ethers.Interface(REGISTRY_ABI);
  const rows = await Promise.all(events.map(async (ev) => {
    const fp = ev.args.fingerprint;
    let ref = null;
    try {
      const tx = await provider().getTransaction(ev.transactionHash);
      const parsed = tx ? iface.parseTransaction({ data: tx.data }) : null;
      if (parsed && parsed.name === "register") ref = parsed.args[0];
    } catch { /* ignore */ }
    const [inv, fund, rep] = await Promise.all([
      invoiceView(fp).catch(() => null),
      fundingView(fp).catch(() => null),
      repaidView(fp).catch(() => "0"),
    ]);
    return {
      fp,
      ref,
      txHash: ev.transactionHash,
      blockNumber: ev.blockNumber,
      issuer: inv?.issuer || ev.args.issuer,
      debtor: inv?.debtor || ev.args.debtor,
      faceValue: inv?.faceValue || ethers.formatUnits(ev.args.faceValue, 6),
      financingTarget: inv?.financingTarget || ethers.formatUnits(ev.args.financingTarget, 6),
      originationFee: inv?.originationFee || "0",
      maturity: inv?.maturity || Number(ev.args.maturity),
      status: inv?.status || "Submitted",
      raised: fund?.raised || "0",
      target: fund?.target || "0",
      finalized: Boolean(fund?.finalized),
      refunded: Boolean(fund?.refunded),
      repaid: rep,
    };
  }));
  return rows.reverse();
}

/// Unsigned calldata for queue/execute of a known proposal (MetaMask path).
function govTxData(proposalId, step) {
  const p = _proposals.get(String(proposalId));
  if (!p) throw new Error("unknown proposal");
  if (step !== "queue" && step !== "execute") throw new Error("bad step");
  return txData("governor", step, [p.targets, p.values, p.calldatas, p.descHash]);
}

/// Build unsigned tx data {to, data} for a contract call — used by the
/// non-custodial MetaMask path (client signs & broadcasts itself).
function txData(contractKey, method, args = []) {
  const abis = { registry: REGISTRY_ABI, escrow: ESCROW_ABI, repayment: REPAYMENT_ABI,
    disputes: DISPUTES_ABI, governor: GOV_ABI, executor: EXECUTOR_ABI,
    usdc: USDC_ABI, govToken: GT_ABI, vstake: STAKE_ABI, participation: TOKEN_ABI };
  const addrKey = { registry: "registry", escrow: "escrow", repayment: "repayment",
    disputes: "disputes", governor: "governor", executor: "governance",
    usdc: "usdc", govToken: "govToken", vstake: "vstake", participation: "participation" };
  const to = A[addrKey[contractKey]];
  if (!to || !abis[contractKey]) throw new Error("unknown contract " + contractKey);
  const iface = new ethers.Interface(abis[contractKey]);
  return { to, data: iface.encodeFunctionData(method, args) };
}

module.exports = {
  A, isConfigured, STATUS, ACTIONS, ABIS: {
    registry: REGISTRY_ABI, escrow: ESCROW_ABI, repayment: REPAYMENT_ABI,
    disputes: DISPUTES_ABI, governor: GOV_ABI, executor: EXECUTOR_ABI,
    usdc: USDC_ABI, govToken: GT_ABI, vstake: STAKE_ABI, participation: TOKEN_ABI,
  },
  registerInvoice, confirmIssuer, ackDebtor, verifyInvoice, startFundraising,
  openFunding, cancelInvoice, contribute, claimExpiryRefund,
  repay, claim, declareDefault, raiseDispute, resolveDispute,
  proposeGov, voteGov, queueGov, executeGov, proposalState, proposalParams,
  adminProposeGov, adminVoteGov, adminQueueGov, adminExecuteGov,
  allowInvestor, grantVerifier, fundUserTiUsdc, fundUserGt, selfDelegate,
  stakeVerifier, unstakeVerifier, verifierStakeOf, txData, govTxData,
  invoiceView, fundingView, participationBalance, tiBalance, repaidView, claimedView, disputeView, listInvoices,
};
