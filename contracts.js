/**
 * Extended protocol contracts client — wraps the deployed instances of
 * GatewayToken, PaymentSplitter, TimelockVault, MilestoneEscrow and
 * RecurringPayment. All writes are signed by the acting user's wallet via
 * wallets.contractCall (serialized per-user nonces).
 */
const { ethers } = require("ethers");
const wallets = require("./wallets");

const ADDR = {
  token: process.env.TOKEN_ADDRESS,
  govToken: process.env.GOV_TOKEN_ADDRESS,
  splitter: process.env.SPLITTER_ADDRESS,
  vault: process.env.VAULT_ADDRESS,
  milestone: process.env.MILESTONE_ADDRESS,
  recurring: process.env.RECURRING_ADDRESS,
};

const ERC20_ABI = [
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

const GOV_ABI = [
  "function delegate(address delegatee)",
  "function getVotes(address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function symbol() view returns (string)",
];

const SPLITTER_ABI = [
  "function deposit(uint256 amount)",
  "function release(address payee) returns (uint256)",
  "function payeeCount() view returns (uint256)",
  "function getPayee(uint256) view returns (address account, uint16 shareBps, uint256 credit)",
  "function outstanding() view returns (uint256)",
];

const VAULT_ABI = [
  "function deposit(uint256 amount, uint64 lockDuration) returns (uint256)",
  "function withdraw(uint256 vaultId)",
  "function vaultCount() view returns (uint256)",
  "function getEntry(uint256) view returns (address owner, uint256 principal, uint64 unlockAt, uint16 penaltyBps, bool exited)",
  "function vaultsOf(address) view returns (uint256[])",
  "function isSolvent() view returns (bool)",
];

const MILESTONE_ABI = [
  "function fund(bytes32 escrowId, address payee, address token, uint256 totalAmount, uint64 deadline, bytes32[] milestoneIds, uint256[] milestoneAmounts)",
  "function approveMilestone(bytes32 escrowId, bytes32 milestoneId)",
  "function claimMilestone(bytes32 escrowId, bytes32 milestoneId)",
  "function raiseDispute(bytes32 escrowId)",
  "function getMilestones(bytes32) view returns (bytes32[] ids, uint256[] amounts, bool[] approved, bool[] claimed)",
  "function getEscrow(bytes32) view returns (address buyer, address payee, address token, uint256 totalAmount, uint256 releasedAmount, uint64 deadline, uint8 status)",
];

const RECURRING_ABI = [
  "function createMandate(bytes32 mandateId, address payee, address token, uint256 amountPerPeriod, uint32 intervalSeconds, uint32 maxPeriods, uint64 startAt, uint256 maxTotal)",
  "function charge(bytes32 mandateId)",
  "function cancel(bytes32 mandateId)",
  "function nextChargeAt(bytes32) view returns (uint64)",
  "function getMandate(bytes32) view returns (address subscriber, address payee, address token, uint256 amountPerPeriod, uint32 intervalSeconds, uint32 periodsCharged, uint256 totalCharged, bool active)",
];

function decimals() { return 6; } // mUSDC
function toUnits(amount) { return ethers.parseUnits(String(amount), decimals()); }
function isConfigured() {
  return Boolean(ADDR.govToken && ADDR.splitter && ADDR.vault && ADDR.milestone && ADDR.recurring);
}

/** Approve `spender` for `amount` mUSDC from the user's wallet (MaxUint256). */
async function approve(user, spender) {
  return wallets.contractCall(user, ADDR.token, ERC20_ABI, "approve",
    [spender, ethers.MaxUint256]);
}

// ------------------------- GovernanceToken -------------------------
async function govDelegate(user, delegatee) {
  return wallets.contractCall(user, ADDR.govToken, GOV_ABI, "delegate", [delegatee]);
}

async function govVotes(user) {
  return wallets.contractView(user, ADDR.govToken, GOV_ABI, "getVotes", [user.walletAddress]);
}

// --------------------------- PaymentSplitter ------------------------
async function splitterDeposit(user, amount) {
  await approve(user, ADDR.splitter);
  return wallets.contractCall(user, ADDR.splitter, SPLITTER_ABI, "deposit", [toUnits(amount)]);
}

async function splitterRelease(user, payee) {
  return wallets.contractCall(user, ADDR.splitter, SPLITTER_ABI, "release", [payee]);
}

async function splitterInfo() {
  const c = ADDR.splitter;
  const outstanding = await wallets.viewCall(c, SPLITTER_ABI, "outstanding");
  return { outstanding: ethers.formatUnits(outstanding, 6) };
}

// ----------------------------- TimelockVault -------------------------
async function vaultDeposit(user, amount, lockDays = 0) {
  await approve(user, ADDR.vault);
  const lock = lockDays > 0 ? BigInt(Math.round(lockDays * 86400)) : 0n;
  return wallets.contractCall(user, ADDR.vault, VAULT_ABI, "deposit", [toUnits(amount), lock]);
}

async function vaultWithdraw(user, vaultId) {
  return wallets.contractCall(user, ADDR.vault, VAULT_ABI, "withdraw", [vaultId]);
}

async function vaultsOf(user) {
  const ids = await wallets.contractView(user, ADDR.vault, VAULT_ABI, "vaultsOf", [user.walletAddress]);
  const out = [];
  for (const id of ids) {
    const e = await wallets.contractView(user, ADDR.vault, VAULT_ABI, "getEntry", [id]);
    out.push({
      id: Number(id),
      principal: ethers.formatUnits(e.principal, 6),
      unlockAt: Number(e.unlockAt),
      penaltyBps: Number(e.penaltyBps),
      exited: e.exited,
    });
  }
  return out;
}

// ---------------------------- MilestoneEscrow ------------------------
async function milestoneFund(user, { escrowId, payee, amount, days, milestones }) {
  await approve(user, ADDR.milestone);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + days * 86400);
  const ids = milestones.map((m) => ethers.id(m.id || String(Math.random())));
  const amts = milestones.map((m) => toUnits(m.amount));
  return wallets.contractCall(user, ADDR.milestone, MILESTONE_ABI, "fund",
    [ethers.id(escrowId), payee, ADDR.token, toUnits(amount), deadline, ids, amts]);
}

async function milestoneAction(user, action, escrowId, milestoneId) {
  return wallets.contractCall(user, ADDR.milestone, MILESTONE_ABI, action,
    [ethers.id(escrowId), ethers.id(milestoneId)]);
}

// ---------------------------- RecurringPayment ------------------------
async function recurringCreate(user, { mandateId, payee, amount, intervalHours, maxPeriods, startInHours, maxTotal }) {
  await approve(user, ADDR.recurring);
  const startAt = BigInt(Math.floor(Date.now() / 1000) + startInHours * 3600);
  return wallets.contractCall(user, ADDR.recurring, RECURRING_ABI, "createMandate",
    [ethers.id(mandateId), payee, ADDR.token, toUnits(amount),
     intervalHours * 3600, maxPeriods || 0, startAt, maxTotal ? toUnits(maxTotal) : 0n]);
}

async function recurringCharge(user, mandateId) {
  return wallets.contractCall(user, ADDR.recurring, RECURRING_ABI, "charge", [ethers.id(mandateId)]);
}

async function recurringCancel(user, mandateId) {
  return wallets.contractCall(user, ADDR.recurring, RECURRING_ABI, "cancel", [ethers.id(mandateId)]);
}

module.exports = {
  ADDR, isConfigured,
  govDelegate, govVotes,
  splitterDeposit, splitterRelease, splitterInfo,
  vaultDeposit, vaultWithdraw, vaultsOf,
  milestoneFund, milestoneAction,
  recurringCreate, recurringCharge, recurringCancel,
};
