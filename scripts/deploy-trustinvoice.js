const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

/**
 * Deploy the TRUST-INVOICE suite (v2 — institutional grade):
 *   MockUSDC · GatewayToken(GOV) · InvoiceRegistry · InvoiceParticipationToken
 *   FundingEscrow · RepaymentManager · DisputeManager
 *   TimelockController + OZ Governor stack + GovernanceExecutor
 *   VerifierStake (skin-in-the-game for verifiers)
 *
 * Governance flow: propose → vote (GT-weighted, checkpointed) → queue →
 * timelock delay → execute → GovernanceExecutor → registry.applyGovernance.
 *
 *   npx hardhat run scripts/deploy-trustinvoice.js --network localhost
 */
function upsertEnv(key, value) {
  const envPath = path.join(__dirname, "..", ".env");
  let lines = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8").split(/\r?\n/) : [];
  const idx = lines.findIndex((l) => l.startsWith(key + "="));
  if (idx >= 0) lines[idx] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
  fs.writeFileSync(envPath, lines.join("\n"));
}

async function main() {
  const [deployer, arbitrator, treasury] = await ethers.getSigners();
  console.log("Deployer:", deployer.address);
  console.log("Arbitrator:", arbitrator.address);
  console.log("Treasury:", treasury.address);

  // ---- Mock stablecoin (6 decimals) ----
  const USDC = await ethers.getContractFactory("MockUSDC");
  const usdc = await USDC.deploy("USD Coin", "USDC", 6, ethers.parseUnits("10000000", 6));
  await usdc.waitForDeployment();
  const usdcAddr = await usdc.getAddress();
  console.log("MockUSDC:", usdcAddr);

  // ---- Governance token (ERC20Votes + Permit) ----
  const GT = await ethers.getContractFactory("GatewayToken");
  const gt = await GT.deploy(deployer.address, ethers.parseUnits("1000000", 18), "TrustInvoiceGov", "TIG");
  await gt.waitForDeployment();
  const gtAddr = await gt.getAddress();
  console.log("GovToken:", gtAddr);
  await (await gt.delegate(deployer.address)).wait();

  // ---- InvoiceRegistry ----
  const Reg = await ethers.getContractFactory("InvoiceRegistry");
  const registry = await Reg.deploy(deployer.address, arbitrator.address, treasury.address);
  await registry.waitForDeployment();
  const regAddr = await registry.getAddress();
  console.log("InvoiceRegistry:", regAddr);

  // ---- InvoiceParticipationToken (ERC-1155) ----
  const PT = await ethers.getContractFactory("InvoiceParticipationToken");
  const pt = await PT.deploy(deployer.address, "");
  await pt.waitForDeployment();
  const ptAddr = await pt.getAddress();
  console.log("ParticipationToken:", ptAddr);

  // ---- FundingEscrow ----
  const FE = await ethers.getContractFactory("FundingEscrow");
  const escrow = await FE.deploy(regAddr, ptAddr, usdcAddr);
  await escrow.waitForDeployment();
  const escrowAddr = await escrow.getAddress();
  console.log("FundingEscrow:", escrowAddr);

  // ---- RepaymentManager ----
  const RM = await ethers.getContractFactory("RepaymentManager");
  const repayment = await RM.deploy(regAddr, ptAddr, usdcAddr);
  await repayment.waitForDeployment();
  const repaymentAddr = await repayment.getAddress();
  console.log("RepaymentManager:", repaymentAddr);

  // ---- DisputeManager ----
  const DM = await ethers.getContractFactory("DisputeManager");
  const disputes = await DM.deploy(regAddr, escrowAddr, ptAddr);
  await disputes.waitForDeployment();
  const disputesAddr = await disputes.getAddress();
  console.log("DisputeManager:", disputesAddr);

  // ---- VerifierStake (minimum 500 stablecoin units of skin in the game) ----
  const VS = await ethers.getContractFactory("VerifierStake");
  const minStake = ethers.parseUnits("500", 6);
  const vstake = await VS.deploy(deployer.address, usdcAddr, minStake, treasury.address);
  await vstake.waitForDeployment();
  const vstakeAddr = await vstake.getAddress();
  console.log("VerifierStake:", vstakeAddr);
  await (await registry.setVerifierStake(vstakeAddr)).wait();

  // ---- TimelockController (2-day execution delay) ----
  const ONE_DAY = 24 * 60 * 60;
  const minDelay = 60; // 60-second timelock (local demo; production would use days)
  const proposers = [deployer.address];
  const executors = [ethers.ZeroAddress]; // address(0) = anyone may execute after delay
  const Timelock = await ethers.getContractFactory("TimelockController");
  const timelock = await Timelock.deploy(minDelay, proposers, executors, deployer.address);
  await timelock.waitForDeployment();
  const timelockAddr = await timelock.getAddress();
  console.log("TimelockController:", timelockAddr);

  // ---- GovernanceExecutor — sole GOVERNANCE_ROLE holder ----
  const GE = await ethers.getContractFactory("GovernanceExecutor");
  const executor = await GE.deploy(deployer.address, regAddr, timelockAddr);
  await executor.waitForDeployment();
  const executorAddr = await executor.getAddress();
  console.log("GovernanceExecutor:", executorAddr);

  // ---- OZ Governor (modular stack, single deployment) ----
  const Gov = await ethers.getContractFactory("TrustInvoiceGovernor");
  const governor = await Gov.deploy(
    "TrustInvoiceGovernor",
    gtAddr,                  // IVotes — TIG checkpoints
    timelockAddr,
    1,                       // votingDelay (blocks)
    100,                     // votingPeriod (blocks)
    ethers.parseEther("1"),  // proposalThreshold: ≥1 TIG
    10                       // quorum: 10% of past supply
  );
  await governor.waitForDeployment();
  const governorAddr = await governor.getAddress();
  console.log("TrustInvoiceGovernor:", governorAddr);

  // Governor must be able to queue/execute through the timelock.
  // GovernorTimelockControl self-grants PROPOSOR/CANCELLER on the timelock;
  // ensure the timelock accepts the governor as executor path is automatic
  // (executors=[address(0)] means permissionless execution post-delay).
  const TIMELOCK_PROPOSER = await timelock.PROPOSER_ROLE();
  const TIMELOCK_CANCELLER = await timelock.CANCELLER_ROLE();
  await (await timelock.grantRole(TIMELOCK_PROPOSER, governorAddr)).wait();
  await (await timelock.grantRole(TIMELOCK_CANCELLER, governorAddr)).wait();

  // ---- Wire roles & modules ----
  for (const m of [escrowAddr, repaymentAddr, disputesAddr]) {
    await (await registry.setModule(m, true)).wait();
  }
  await (await registry.grantRole(await registry.GOVERNANCE_ROLE(), executorAddr)).wait();
  await (await registry.grantRole(await registry.SECURITY_COUNCIL_ROLE(), executorAddr)).wait();
  // Revoke the deployer's direct GOVERNANCE_ROLE — ONLY the timelocked
  // executor may change parameters. Admin keeps DEFAULT_ADMIN for wiring.
  await (await registry.revokeRole(await registry.GOVERNANCE_ROLE(), deployer.address)).wait();
  await (await pt.grantRole(await pt.MINTER_ROLE(), escrowAddr)).wait();
  await (await pt.grantRole(await pt.BURNER_ROLE(), escrowAddr)).wait();
  await (await pt.grantRole(await pt.BURNER_ROLE(), disputesAddr)).wait();
  // Slasher: arbitrator EOA + governance executor path via admin
  await (await vstake.grantRole(await vstake.SLASHER_ROLE(), arbitrator.address)).wait();
  console.log("roles & modules wired");

  // ---- Persist to .env ----
  const env = {
    TI_USDC: usdcAddr, TI_GOV_TOKEN: gtAddr, TI_REGISTRY: regAddr,
    TI_PARTICIPATION: ptAddr, TI_ESCROW: escrowAddr, TI_REPAYMENT: repaymentAddr,
    TI_DISPUTES: disputesAddr, TI_GOVERNANCE: executorAddr,
    TI_GOVERNOR: governorAddr, TI_TIMELOCK: timelockAddr,
    TI_VERIFIER_STAKE: vstakeAddr,
  };
  for (const [k, v] of Object.entries(env)) upsertEnv(k, v);

  console.log("\n=== TRUST-INVOICE deployment summary ===");
  for (const [k, v] of Object.entries(env)) console.log(`  ${k.padEnd(18)} ${v}`);
  console.log(`  Deployer/treasury   ${deployer.address}`);
  console.log(`  Dispute arbitrator  ${arbitrator.address}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
