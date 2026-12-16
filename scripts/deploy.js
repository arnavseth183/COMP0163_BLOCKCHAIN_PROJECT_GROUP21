const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

/**
 * Deploy the full TransactChain protocol suite:
 *   MockUSDC (settlement token) · PaymentGateway (escrow+fees+disputes)
 *   GatewayToken (governance) · PaymentSplitter · TimelockVault
 *   MilestoneEscrow · RecurringPayment
 *
 * Writes contract addresses back into .env automatically.
 *
 *   npx hardhat run scripts/deploy.js --network localhost
 *   npx hardhat run scripts/deploy.js --network sepolia
 */
const FEE_TIERS = [
  [840, 25], [826, 30], [356, 100], [392, 40], [276, 35], [250, 35],
];

function upsertEnv(key, value) {
  const envPath = path.join(__dirname, "..", ".env");
  let lines = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8").split(/\r?\n/) : [];
  const idx = lines.findIndex((l) => l.startsWith(key + "="));
  if (idx >= 0) lines[idx] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
  fs.writeFileSync(envPath, lines.join("\n"));
}

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("Deployer:", deployer.address);

  // ---- Settlement token ----
  const Token = await ethers.getContractFactory("MockUSDC");
  const token = await Token.deploy("Mock USD Coin", "mUSDC", 6, ethers.parseUnits("1000000", 6));
  await token.waitForDeployment();
  const tokenAddr = await token.getAddress();
  console.log("MockUSDC:", tokenAddr);

  // ---- Core escrow gateway ----
  const Gateway = await ethers.getContractFactory("PaymentGateway");
  const gateway = await Gateway.deploy(deployer.address, deployer.address);
  await gateway.waitForDeployment();
  const gatewayAddr = await gateway.getAddress();
  console.log("PaymentGateway:", gatewayAddr);

  // Seed jurisdiction fee tiers through the governance timelock.
  const changeIds = [];
  for (const [country, bps] of FEE_TIERS) {
    const tx = await gateway.proposeFeeChange(25, country, bps);
    const receipt = await tx.wait();
    const log = receipt.logs.find((l) => l.fragment?.name === "FeeChangeProposed");
    changeIds.push(log.args.changeId);
  }
  const isLocal = (await ethers.provider.getNetwork()).chainId === 31337n;
  if (isLocal) {
    await ethers.provider.send("evm_increaseTime", [49 * 3600]);
    await ethers.provider.send("evm_mine");
  } else {
    console.log("NOTE: non-local chain — fee tiers are PROPOSED but timelocked.");
    console.log("Run applyFeeChange on each id after 48h (ids logged by events).");
    return finish(deployer, tokenAddr, gatewayAddr, null);
  }
  for (const id of changeIds) await (await gateway.applyFeeChange(id)).wait();
  console.log("fee tiers applied");

  // ---- Governance token ----
  const GT = await ethers.getContractFactory("GatewayToken");
  const gt = await GT.deploy(deployer.address, ethers.parseUnits("1000000", 18), "GatewayToken", "GT");
  await gt.waitForDeployment();
  const gtAddr = await gt.getAddress();
  console.log("GatewayToken:", gtAddr);
  await (await gt.delegate(deployer.address)).wait();

  // ---- Payment splitter: deployer 60% / treasury 40% ----
  const Splitter = await ethers.getContractFactory("PaymentSplitter");
  const splitter = await Splitter.deploy(
    tokenAddr, [deployer.address, deployer.address], [6000, 4000]
  );
  await splitter.waitForDeployment();
  const splitterAddr = await splitter.getAddress();
  console.log("PaymentSplitter:", splitterAddr);

  // ---- Timelock vault: 10% early-exit penalty, 30-day default lock ----
  const Vault = await ethers.getContractFactory("TimelockVault");
  const vault = await Vault.deploy(tokenAddr, deployer.address, 1000, 30 * 24 * 3600);
  await vault.waitForDeployment();
  const vaultAddr = await vault.getAddress();
  console.log("TimelockVault:", vaultAddr);

  // ---- Milestone escrow (arbitrator = deployer for demo) ----
  const Milestone = await ethers.getContractFactory("MilestoneEscrow");
  const milestone = await Milestone.deploy(deployer.address);
  await milestone.waitForDeployment();
  const milestoneAddr = await milestone.getAddress();
  console.log("MilestoneEscrow:", milestoneAddr);

  // ---- Recurring payments ----
  const Recurring = await ethers.getContractFactory("RecurringPayment");
  const recurring = await Recurring.deploy();
  await recurring.waitForDeployment();
  const recurringAddr = await recurring.getAddress();
  console.log("RecurringPayment:", recurringAddr);

  await finish(deployer, tokenAddr, gatewayAddr, {
    GT: gtAddr, SPLITTER: splitterAddr, VAULT: vaultAddr,
    MILESTONE: milestoneAddr, RECURRING: recurringAddr,
  });
}

async function finish(deployer, tokenAddr, gatewayAddr, addrs) {
  upsertEnv("TOKEN_ADDRESS", tokenAddr);
  upsertEnv("GATEWAY_ADDRESS", gatewayAddr);
  if (addrs) {
    upsertEnv("GOV_TOKEN_ADDRESS", addrs.GT);
    upsertEnv("SPLITTER_ADDRESS", addrs.SPLITTER);
    upsertEnv("VAULT_ADDRESS", addrs.VAULT);
    upsertEnv("MILESTONE_ADDRESS", addrs.MILESTONE);
    upsertEnv("RECURRING_ADDRESS", addrs.RECURRING);
  }
  console.log("\n.env updated.");
  console.log("\nDeployment summary:");
  console.log(`  MockUSDC        ${tokenAddr}`);
  console.log(`  PaymentGateway  ${gatewayAddr}`);
  if (addrs) {
    for (const [k, v] of Object.entries(addrs)) console.log(`  ${k.padEnd(15)} ${v}`);
  }
  console.log(`  Deployer/treasury ${deployer.address}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
