const { ethers } = require("hardhat");
try { process.loadEnvFile(); } catch { /* .env optional */ }

/**
 * Seed TRUST-INVOICE demo state through the REAL governance path:
 *   propose → vote → queue → timelock → execute (evm time-travel on local
 *   Hardhat only — on a public chain these steps take real time).
 *
 *  1. Stakes the deployer-verifier in VerifierStake (verify() requires it).
 *  2. Allowlists demo investor wallets via GovAction.SetEligibleInvestor.
 *  3. Tops up demo wallets with TI-USDC for funding.
 *
 *   npx hardhat run scripts/seed-ti-demo.js --network localhost
 */
const A = {
  usdc: process.env.TI_USDC, registry: process.env.TI_REGISTRY,
  governor: process.env.TI_GOVERNOR, executor: process.env.TI_GOVERNANCE,
  vstake: process.env.TI_VERIFIER_STAKE,
};
const USDC = (n) => ethers.parseUnits(String(n), 6);

// wallets observed in data/users.json + protocol signers
const SEED_WALLETS = [
  "0xa061DFCaA48558e1387F59809d76B3BB5b8b721D", // alice2
  "0xdDF1DD1eDCC3F11cc10F1a99e5b83a43108FC08B", // bob2
  "0x7F1f077a6EFB58003229Bf34BeFea448C78ddbDf", // jr
  "0x0b9c9C50d71953273551F8c53C5eC59089A9460C", // arnav
];

const REG_ABI = [
  "function applyGovernance(uint8,bytes)",
  "function isEligibleInvestor(address) view returns (bool)",
];
const EXEC_ABI = ["function executeAction(uint8,bytes)"];
const GOV_ABI = [
  "function propose(address[],uint256[],bytes[],string) returns (uint256)",
  "function castVote(uint256,uint8) returns (uint256)",
  "function queue(address[],uint256[],bytes[],bytes32) returns (uint256)",
  "function execute(address[],uint256[],bytes[],bytes32) returns (uint256)",
  "function state(uint256) view returns (uint8)",
  "event ProposalCreated(uint256 proposalId,address proposer,address[] targets,uint256[] values,string[] signatures,bytes[] calldatas,uint256 voteStart,uint256 voteEnd,string description)",
];
const USDC_ABI = [
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
];
const STAKE_ABI = [
  "function stake(uint256,address)",
  "function stakeOf(address) view returns (uint256)",
  "function minimumStake() view returns (uint256)",
];

async function mineBlocks(n) {
  for (let i = 0; i < n; i++) await ethers.provider.send("evm_mine");
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const usdc = new ethers.Contract(A.usdc, USDC_ABI, deployer);
  const vstake = new ethers.Contract(A.vstake, STAKE_ABI, deployer);
  const gov = new ethers.Contract(A.governor, GOV_ABI, deployer);
  const exec = new ethers.Contract(A.executor, EXEC_ABI, deployer);
  const reg = new ethers.Contract(A.registry, REG_ABI, deployer);

  // ---- 1. verifier stake for the deployer (relayer) ----
  const have = await vstake.stakeOf(deployer.address);
  const min = await vstake.minimumStake();
  if (have < min) {
    const top = min * 4n;
    await (await usdc.approve(A.vstake, ethers.MaxUint256)).wait();
    await (await vstake.stake(top, deployer.address)).wait();
    console.log(`staked ${ethers.formatUnits(top, 6)} mUSDC for verifier ${deployer.address}`);
  } else {
    console.log("verifier stake already sufficient");
  }

  // ---- 2. allowlist demo wallets via governance ----
  const execIface = new ethers.Interface(EXEC_ABI);
  const votingPeriod = Number(await gov.votingPeriod?.() ?? 100);

  for (const w of SEED_WALLETS) {
    const already = await reg.isEligibleInvestor(w);
    if (already) { console.log(`already allowlisted ${w}`); continue; }

    const params = coder.encode(["address", "bool"], [w, true]);
    const calldata = execIface.encodeFunctionData("executeAction", [2, params]); // SetEligibleInvestor
    const targets = [A.executor], values = [0], calldatas = [calldata];
    const desc = `allowlist ${w.slice(0, 8)}-${Date.now()}`;
    const descHash = ethers.keccak256(ethers.toUtf8Bytes(desc));

    const ptx = await gov.propose(targets, values, calldatas, desc);
    const pr = await ptx.wait();
    const ev = pr.logs.map((l) => { try { return gov.interface.parseLog(l); } catch { return null; } })
      .find((e) => e && e.name === "ProposalCreated");
    const pid = ev.args.proposalId;
    console.log(`proposed ${pid} for ${w}`);

    await mineBlocks(2);      // clear votingDelay → proposal Active
    await gov.castVote(pid, 1); // For
    await mineBlocks(120);      // votingDelay + votingPeriod (100) + margin
    await gov.queue(targets, values, calldatas, descHash);
    await ethers.provider.send("evm_increaseTime", [3700]); // > 1h timelock
    await ethers.provider.send("evm_mine");
    await gov.execute(targets, values, calldatas, descHash);
    console.log(`executed — ${w} allowlisted`);
  }

  // ---- 3. top up demo wallets with TI-USDC ----
  for (const w of SEED_WALLETS) {
    const bal = await usdc.balanceOf(w);
    if (bal < USDC(5_000)) {
      await (await usdc.transfer(w, USDC(10_000))).wait();
      console.log(`funded ${w} with 10,000 TI-USDC`);
    }
  }
  console.log("seed complete");
}

main().catch((e) => { console.error(e); process.exit(1); });
