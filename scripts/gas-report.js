const { ethers } = require("hardhat");

/**
 * Gas report for TRUST-INVOICE major operations.
 * Runs the full lifecycle on the in-process Hardhat network and prints
 * gasUsed per transaction — real measurements, not estimates.
 *
 *   npx hardhat run scripts/gas-report.js
 */
const USDC = (n) => ethers.parseUnits(String(n), 6);
const DAY = 86400;

async function gas(label, txPromise) {
  const tx = await txPromise;
  const receipt = await tx.wait();
  console.log(`${label.padEnd(38)} ${receipt.gasUsed.toString().padStart(8)} gas`);
  return receipt;
}

async function main() {
  const [admin, issuer, debtor, verifier, arb, investorA, investorB] = await ethers.getSigners();

  const usdc = await (await ethers.getContractFactory("MockUSDC"))
    .deploy("USD Coin", "USDC", 6, USDC(1_000_000));
  await usdc.waitForDeployment();
  const gt = await (await ethers.getContractFactory("GatewayToken"))
    .deploy(admin.address, ethers.parseUnits("1000000", 18), "Gov", "GOV");
  await gt.waitForDeployment();
  const reg = await (await ethers.getContractFactory("InvoiceRegistry"))
    .deploy(admin.address, arb.address, admin.address);
  await reg.waitForDeployment();
  const pt = await (await ethers.getContractFactory("InvoiceParticipationToken"))
    .deploy(admin.address, "");
  await pt.waitForDeployment();
  const esc = await (await ethers.getContractFactory("FundingEscrow"))
    .deploy(await reg.getAddress(), await pt.getAddress(), await usdc.getAddress());
  await esc.waitForDeployment();
  const rep = await (await ethers.getContractFactory("RepaymentManager"))
    .deploy(await reg.getAddress(), await pt.getAddress(), await usdc.getAddress());
  await rep.waitForDeployment();
  const dsp = await (await ethers.getContractFactory("DisputeManager"))
    .deploy(await reg.getAddress(), await esc.getAddress(), await pt.getAddress());
  await dsp.waitForDeployment();
  // Governance stack: TimelockController + GovernanceExecutor + OZ Governor
  const Timelock = await ethers.getContractFactory("TimelockController");
  const timelock = await Timelock.deploy(3600, [admin.address], [ethers.ZeroAddress], admin.address);
  await timelock.waitForDeployment();
  const GE = await ethers.getContractFactory("GovernanceExecutor");
  const exec = await GE.deploy(admin.address, await reg.getAddress(), await timelock.getAddress());
  await exec.waitForDeployment();
  const Gov = await ethers.getContractFactory("TrustInvoiceGovernor");
  const gov = await Gov.deploy("TrustInvoiceGovernor", await gt.getAddress(), await timelock.getAddress(),
    1, 10, ethers.parseEther("1"), 10);
  await gov.waitForDeployment();
  const tlProp = await timelock.PROPOSER_ROLE();
  const tlCanc = await timelock.CANCELLER_ROLE();
  await timelock.grantRole(tlProp, await gov.getAddress());
  await timelock.grantRole(tlCanc, await gov.getAddress());
  const execIface = new ethers.Interface(["function executeAction(uint8,bytes)"]);
  const govIface = new ethers.Interface([
    "function propose(address[],uint256[],bytes[],string) returns (uint256)",
    "function castVote(uint256,uint8)",
    "function queue(address[],uint256[],bytes[],bytes32)",
    "function execute(address[],uint256[],bytes[],bytes32)",
    "event ProposalCreated(uint256,address,address[],uint256[],string[],bytes[],uint256,uint256,string)",
  ]);

  for (const m of [await esc.getAddress(), await rep.getAddress(), await dsp.getAddress()])
    await reg.setModule(m, true);
  await reg.grantRole(await reg.GOVERNANCE_ROLE(), await exec.getAddress());
  await reg.grantRole(await reg.SECURITY_COUNCIL_ROLE(), await exec.getAddress());
  await pt.grantRole(await pt.MINTER_ROLE(), await esc.getAddress());
  await pt.grantRole(await pt.BURNER_ROLE(), await esc.getAddress());
  await pt.grantRole(await pt.BURNER_ROLE(), await dsp.getAddress());
  await reg.grantRole(await reg.VERIFIER_ROLE(), verifier.address);
  const allow = ethers.AbiCoder.defaultAbiCoder().encode(["address","bool"],[investorA.address,true]);
  await reg.applyGovernance(2, allow);
  const allow2 = ethers.AbiCoder.defaultAbiCoder().encode(["address","bool"],[investorB.address,true]);
  await reg.applyGovernance(2, allow2);

  for (const u of [issuer, debtor, investorA, investorB]) {
    await usdc.transfer(u.address, USDC(50_000));
    await usdc.connect(u).approve(await esc.getAddress(), ethers.MaxUint256);
    await usdc.connect(u).approve(await rep.getAddress(), ethers.MaxUint256);
  }

  console.log("\n=== TRUST-INVOICE gas report (local Hardhat, cancun) ===\n");

  const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
  const regTx = await gas("registry.register", reg.connect(issuer).register(
    "INV-GAS", debtor.address, USDC(10_000), USDC(9_500), mat, ethers.id("doc")));
  const fp = await reg.computeFingerprint(issuer.address, debtor.address, "INV-GAS");
  await gas("registry.confirmByIssuer", reg.connect(issuer).confirmByIssuer(fp));
  await gas("registry.acknowledgeByDebtor", reg.connect(debtor).acknowledgeByDebtor(fp));
  await gas("registry.verify (verifier)", reg.connect(verifier).verify(fp));
  await gas("registry.startFundraising", reg.startFundraising(fp));
  await gas("escrow.openFunding", esc.openFunding(fp));
  await gas("escrow.contribute 3800 (A)", esc.connect(investorA).contribute(fp, USDC(3_800)));
  await gas("escrow.contribute 5700 (B, finalizes)", esc.connect(investorB).contribute(fp, USDC(5_700)));
  await gas("repayment.repay 10000", rep.connect(debtor).repay(fp, USDC(10_000)));
  await gas("repayment.claim (A)", rep.connect(investorA).claim(fp));
  await gas("repayment.claim (B)", rep.connect(investorB).claim(fp));

  // dispute path on a second invoice
  const mat2 = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
  await reg.connect(issuer).register("INV-GAS-2", debtor.address, USDC(5_000), USDC(4_500), mat2, ethers.id("d2"));
  const fp2 = await reg.computeFingerprint(issuer.address, debtor.address, "INV-GAS-2");
  await reg.connect(issuer).confirmByIssuer(fp2);
  await reg.connect(debtor).acknowledgeByDebtor(fp2);
  await reg.connect(verifier).verify(fp2);
  await reg.startFundraising(fp2);
  await esc.openFunding(fp2);
  await esc.connect(investorA).contribute(fp2, USDC(4_500));
  await gas("disputes.raiseDispute", dsp.connect(investorA).raiseDispute(fp2, ethers.id("ev")));
  await gas("disputes.resolveDispute(resume)", dsp.connect(arb).resolveDispute(fp2, 0, 0));

  // governance path (OZ stack)
  await gt.delegate(admin.address);
  const params = ethers.AbiCoder.defaultAbiCoder().encode(["uint16"], [300]);
  const targets = [await exec.getAddress()], values = [0];
  const calldatas = [execIface.encodeFunctionData("executeAction", [3, params])];
  const desc = "gas-report-fee";
  const descHash = ethers.keccak256(ethers.toUtf8Bytes(desc));
  const ptx = await gov.connect(admin).propose(targets, values, calldatas, desc);
  const pr = await ptx.wait();
  const pid = (() => { const e = pr.logs.map((l) => { try { return govIface.parseLog(l); } catch { return null; } })
    .find((x) => x && x.name === "ProposalCreated"); return e.args.proposalId ?? e.args[0]; })();
  for (let i = 0; i < 3; i++) await ethers.provider.send("evm_mine"); // clear votingDelay
  await gas("governance.castVote", gov.connect(admin).castVote(pid, 1));
  for (let i = 0; i < 15; i++) await ethers.provider.send("evm_mine");
  await gas("governance.queue", gov.connect(admin).queue(targets, values, calldatas, descHash));
  await ethers.provider.send("evm_increaseTime", [3700]);
  await ethers.provider.send("evm_mine");
  await gas("governance.execute", gov.connect(admin).execute(targets, values, calldatas, descHash));

  console.log("\nDeployment addresses (this run):");
  for (const [n, c] of [["MockUSDC",usdc],["GovToken",gt],["Registry",reg],["Participation",pt],["Escrow",esc],["Repayment",rep],["Disputes",dsp],["Executor",exec],["Governor",gov],["Timelock",timelock]])
    console.log(`  ${n.padEnd(14)} ${await c.getAddress()}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
