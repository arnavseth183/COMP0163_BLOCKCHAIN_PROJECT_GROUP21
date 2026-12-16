const { expect } = require("chai");
const { ethers } = require("hardhat");

const DAY = 24 * 3600;
const USDC = (n) => ethers.parseUnits(String(n), 6);

/**
 * TRUST-INVOICE end-to-end suite — covers the 20 required scenarios from the
 * developer spec plus financial-invariant checks. All amounts in mUSDC base
 * units (6 decimals); times are unix seconds warped via evm_increaseTime.
 */
describe("TRUST-INVOICE protocol", function () {
  let usdc, registry, token, escrow, repayment, disputes, gov, gt;
  let timelock, executor, vstake;
  let admin, issuer, debtor, verifier, arb, investorA, investorB, rando, council;

  const INVOICE_REF = "INV-2026-001";

  beforeEach(async function () {
    [admin, issuer, debtor, verifier, arb, investorA, investorB, rando, council] =
      await ethers.getSigners();

    // Mock stablecoin (6 decimals) — deployer holds supply, distributes.
    const USDC_ = await ethers.getContractFactory("MockUSDC");
    usdc = await USDC_.deploy("USD Coin", "USDC", 6, USDC(1_000_000));
    await usdc.waitForDeployment();

    // Governance token for voting (18 decimals).
    const GT = await ethers.getContractFactory("GatewayToken");
    gt = await GT.deploy(admin.address, ethers.parseUnits("1000000", 18), "GovToken", "GOV");
    await gt.waitForDeployment();

    // Core protocol.
    const Reg = await ethers.getContractFactory("InvoiceRegistry");
    registry = await Reg.deploy(admin.address, arb.address, admin.address);
    await registry.waitForDeployment();

    const PT = await ethers.getContractFactory("InvoiceParticipationToken");
    token = await PT.deploy(admin.address, "");
    await token.waitForDeployment();

    const FE = await ethers.getContractFactory("FundingEscrow");
    escrow = await FE.deploy(await registry.getAddress(), await token.getAddress(), await usdc.getAddress());
    await escrow.waitForDeployment();

    const RM = await ethers.getContractFactory("RepaymentManager");
    repayment = await RM.deploy(await registry.getAddress(), await token.getAddress(), await usdc.getAddress());
    await repayment.waitForDeployment();

    const DM = await ethers.getContractFactory("DisputeManager");
    disputes = await DM.deploy(await registry.getAddress(), await escrow.getAddress(), await token.getAddress());
    await disputes.waitForDeployment();

    // ---- Governance stack: TimelockController + GovernanceExecutor + OZ Governor ----
    const Timelock = await ethers.getContractFactory("TimelockController");
    timelock = await Timelock.deploy(3600, [admin.address], [ethers.ZeroAddress], admin.address);
    await timelock.waitForDeployment();

    const GE = await ethers.getContractFactory("GovernanceExecutor");
    executor = await GE.deploy(admin.address, await registry.getAddress(), await timelock.getAddress());
    await executor.waitForDeployment();

    const Gov = await ethers.getContractFactory("TrustInvoiceGovernor");
    gov = await Gov.deploy(
      "TrustInvoiceGovernor", await gt.getAddress(), await timelock.getAddress(),
      1, 10, ethers.parseEther("1"), 10 // delay 1 blk, period 10 blk, threshold 1 TIG, quorum 10%
    );
    await gov.waitForDeployment();
    // Governor needs PROPOSER + CANCELLER on the timelock.
    const tlProp = await timelock.PROPOSER_ROLE();
    const tlCanc = await timelock.CANCELLER_ROLE();
    await timelock.grantRole(tlProp, await gov.getAddress());
    await timelock.grantRole(tlCanc, await gov.getAddress());

    // Verifier stake (500 mUSDC minimum).
    const VS = await ethers.getContractFactory("VerifierStake");
    vstake = await VS.deploy(admin.address, await usdc.getAddress(), USDC(500), admin.address);
    await vstake.waitForDeployment();
    await registry.setVerifierStake(await vstake.getAddress());
    // verifier stakes so verify() passes the stake gate
    await usdc.transfer(verifier.address, USDC(50_000));
    await usdc.connect(verifier).approve(await vstake.getAddress(), ethers.MaxUint256);
    await vstake.connect(verifier).stake(USDC(1_000), verifier.address);
    await vstake.grantRole(await vstake.SLASHER_ROLE(), arb.address);

    // Wire roles & modules (admin is DEFAULT_ADMIN on registry).
    for (const m of [await escrow.getAddress(), await repayment.getAddress(), await disputes.getAddress()]) {
      await registry.setModule(m, true);
    }
    const executorAddr = await executor.getAddress();
    await registry.grantRole(await registry.GOVERNANCE_ROLE(), executorAddr);
    await registry.grantRole(await registry.SECURITY_COUNCIL_ROLE(), executorAddr);
    await executor.grantRole(await executor.COUNCIL_ROLE(), council.address);
    await token.grantRole(await token.MINTER_ROLE(), await escrow.getAddress());
    await token.grantRole(await token.BURNER_ROLE(), await escrow.getAddress());
    await token.grantRole(await token.BURNER_ROLE(), await disputes.getAddress());
    // verifier is an authorised verifier (admin appoints — governance action 0)
    await registry.grantRole(await registry.VERIFIER_ROLE(), verifier.address);
    await gt.delegate(admin.address);

    // Fund actors with USDC.
    for (const u of [issuer, debtor, investorA, investorB, rando]) {
      await usdc.transfer(u.address, USDC(50_000));
      await usdc.connect(u).approve(await escrow.getAddress(), ethers.MaxUint256);
      await usdc.connect(u).approve(await repayment.getAddress(), ethers.MaxUint256);
    }

    // Allowlist investors via governance entry point (admin holds role).
    for (const u of [investorA, investorB]) {
      await registry.applyGovernance(2, ethers.AbiCoder.defaultAbiCoder().encode(["address", "bool"], [u.address, true]));
    }
    // rando deliberately NOT allowlisted.
  });

  // ------------------------------------------------------------- helpers
  async function fingerprintFor(ref = INVOICE_REF, issuer_ = issuer, debtor_ = debtor) {
    return registry.computeFingerprint(issuer_.address, debtor_.address, ref);
  }

  /// Registers + attests + verifies + opens fundraising + opens escrow.
  async function setupInvoice({
    ref = INVOICE_REF, face = 10_000, target = 9_500, days = 60, maturityDays = null,
  } = {}) {
    const maturity = (await ethers.provider.getBlock("latest")).timestamp + (maturityDays ?? days) * DAY;
    const fp = await fingerprintFor(ref);
    await registry.connect(issuer).register(ref, debtor.address, USDC(face), USDC(target), maturity, ethers.id("doc-" + ref));
    await registry.connect(issuer).confirmByIssuer(fp);
    await registry.connect(debtor).acknowledgeByDebtor(fp);
    await registry.connect(verifier).verify(fp);
    await registry.startFundraising(fp);
    await escrow.openFunding(fp);
    return fp;
  }

  async function fundInvoice(fp, contributions) {
    for (const [who, amount] of contributions) {
      await escrow.connect(who).contribute(fp, USDC(amount));
    }
  }

  async function statusOf(fp) {
    const t = await registry.invoiceTerms(fp);
    return Number(t[7]); // InvoiceStatus enum index
  }
  const ST = { Submitted:1, Verified:2, Fundraising:3, Funded:4, Settled:5, Cancelled:6, Expired:7, Disputed:8, Defaulted:9 };

  // ------------------------------------------- OZ Governor flow helpers
  const execIface = new ethers.Interface(["function executeAction(uint8,bytes)"]);

  /// Propose a registry GovAction through the full OZ stack.
  /// Returns { proposalId, targets, values, calldatas, descHash } for queue/execute.
  async function proposeGovAction(action, params, desc = "gov-" + action) {
    const execAddr = await executor.getAddress();
    const targets = [execAddr];
    const values = [0];
    const calldatas = [execIface.encodeFunctionData("executeAction", [action, params])];
    const descHash = ethers.keccak256(ethers.toUtf8Bytes(desc));
    const tx = await gov.connect(admin).propose(targets, values, calldatas, desc);
    const receipt = await tx.wait();
    const ev = receipt.logs
      .map((l) => { try { return gov.interface.parseLog(l); } catch { return null; } })
      .find((e) => e && e.name === "ProposalCreated");
    return { proposalId: ev.args.proposalId, targets, values, calldatas, descHash };
  }

  async function voteGov(proposalId, support = true, who = admin) {
    await mineBlocks(2); // clear votingDelay so the proposal is Active
    return gov.connect(who).castVote(proposalId, support ? 1 : 0);
  }

  async function mineBlocks(n) {
    for (let i = 0; i < n; i++) await ethers.provider.send("evm_mine");
  }

  /// Full happy-path: propose → vote → mine past period → queue → warp timelock → execute.
  async function govFlow(action, params, desc) {
    const p = await proposeGovAction(action, params, desc);
    await voteGov(p.proposalId);
    await mineBlocks(15); // votingDelay(1) + votingPeriod(10) + margin
    await gov.queue(p.targets, p.values, p.calldatas, p.descHash);
    await ethers.provider.send("evm_increaseTime", [3700]); // > 1h timelock
    await ethers.provider.send("evm_mine");
    await gov.execute(p.targets, p.values, p.calldatas, p.descHash);
    return p.proposalId;
  }

  // ============================================================ §7 tests

  it("1. registers a valid invoice with fingerprint", async function () {
    const fp = await fingerprintFor();
    await registry.connect(issuer).register(INVOICE_REF, debtor.address, USDC(10_000), USDC(9_500),
      (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY, ethers.id("doc"));
    const t = await registry.invoiceTerms(fp);
    expect(t[0]).to.equal(issuer.address);
    expect(t[1]).to.equal(debtor.address);
    expect(t[2]).to.equal(USDC(10_000));
    expect(t[3]).to.equal(USDC(9_500));
    expect(Number(t[7])).to.equal(ST.Submitted);
    // origination fee snapshot: 2% of face = 200
    expect(t[4]).to.equal(USDC(200));
  });

  it("2. rejects duplicate invoice fingerprints", async function () {
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    await registry.connect(issuer).register(INVOICE_REF, debtor.address, USDC(10_000), USDC(9_500), mat, ethers.id("d"));
    await expect(
      registry.connect(issuer).register(INVOICE_REF, debtor.address, USDC(10_000), USDC(9_500), mat, ethers.id("d"))
    ).to.be.reverted; // DuplicateFingerprint
    // different ref → different fingerprint → ok
    await registry.connect(issuer).register("INV-OTHER", debtor.address, USDC(10_000), USDC(9_500), mat, ethers.id("d"));
  });

  it("3. rejects invalid registrations", async function () {
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    // target >= face
    await expect(registry.connect(issuer).register("X1", debtor.address, USDC(100), USDC(100), mat, ethers.id("d")))
      .to.be.reverted;
    // zero face
    await expect(registry.connect(issuer).register("X2", debtor.address, 0, USDC(90), mat, ethers.id("d")))
      .to.be.reverted;
    // past maturity
    await expect(registry.connect(issuer).register("X3", debtor.address, USDC(100), USDC(90), 1, ethers.id("d")))
      .to.be.reverted;
    // self-debtor
    await expect(registry.connect(issuer).register("X4", issuer.address, USDC(100), USDC(90), mat, ethers.id("d")))
      .to.be.reverted;
    // zero doc hash
    await expect(registry.connect(issuer).register("X5", debtor.address, USDC(100), USDC(90), mat, ethers.ZeroHash))
      .to.be.reverted;
  });

  it("4. verification requires issuer confirm + debtor ack + verifier role", async function () {
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    await registry.connect(issuer).register(INVOICE_REF, debtor.address, USDC(10_000), USDC(9_500), mat, ethers.id("d"));
    const fp = await fingerprintFor();

    // no attestations → fail
    await expect(registry.connect(verifier).verify(fp)).to.be.reverted;
    // issuer confirms only → still fail (debtor missing)
    await registry.connect(issuer).confirmByIssuer(fp);
    await expect(registry.connect(verifier).verify(fp)).to.be.reverted;
    // debtor acks → success
    await registry.connect(debtor).acknowledgeByDebtor(fp);
    await registry.connect(verifier).verify(fp);
    expect(Number(await statusOf(fp))).to.equal(ST.Verified);
  });

  it("5. unauthorised verifier cannot verify", async function () {
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    await registry.connect(issuer).register(INVOICE_REF, debtor.address, USDC(10_000), USDC(9_500), mat, ethers.id("d"));
    const fp = await fingerprintFor();
    await registry.connect(issuer).confirmByIssuer(fp);
    await registry.connect(debtor).acknowledgeByDebtor(fp);
    await expect(registry.connect(rando).verify(fp)).to.be.reverted; // NotVerifier
  });

  it("6. full verification → fundraising → funding opens", async function () {
    const fp = await setupInvoice();
    expect(Number(await statusOf(fp))).to.equal(ST.Fundraising);
    const f = await escrow.fundingOf(fp);
    expect(f[0]).to.equal(USDC(9_500));
    expect(f[2]).to.be.gt(0); // deadline set
  });

  it("7-8. investors contribute; multiple investors fund one invoice", async function () {
    const fp = await setupInvoice();
    await fundInvoice(fp, [[investorA, 3_800], [investorB, 5_700]]);
    expect(Number(await statusOf(fp))).to.equal(ST.Funded);
    const f = await escrow.fundingOf(fp);
    expect(f[1]).to.equal(USDC(9_500));
    expect(f[3]).to.be.true; // finalized
  });

  it("9. overfunding is prevented", async function () {
    const fp = await setupInvoice({ target: 1_000 });
    await escrow.connect(investorA).contribute(fp, USDC(900));
    await expect(escrow.connect(investorB).contribute(fp, USDC(200))).to.be.reverted; // Overfund
    // exact remainder works
    await escrow.connect(investorB).contribute(fp, USDC(100));
    expect(Number(await statusOf(fp))).to.equal(ST.Funded);
  });

  it("9b. non-allowlisted investor cannot contribute", async function () {
    const fp = await setupInvoice({ target: 1_000 });
    await expect(escrow.connect(rando).contribute(fp, USDC(100))).to.be.reverted;
  });

  it("10. funding expiry refunds investors 1:1", async function () {
    const fp = await setupInvoice({ target: 5_000 });
    await fundInvoice(fp, [[investorA, 2_000], [investorB, 2_000]]);
    const aBefore = await usdc.balanceOf(investorA.address);
    const bBefore = await usdc.balanceOf(investorB.address);
    // warp past funding deadline (14 days)
    await ethers.provider.send("evm_increaseTime", [15 * DAY]);
    await ethers.provider.send("evm_mine");
    await escrow.claimExpiryRefund(fp);
    expect(Number(await statusOf(fp))).to.equal(ST.Expired);
    expect(await usdc.balanceOf(investorA.address)).to.equal(aBefore + USDC(2_000));
    expect(await usdc.balanceOf(investorB.address)).to.equal(bBefore + USDC(2_000));
    // second refund attempt reverts
    await expect(escrow.claimExpiryRefund(fp)).to.be.reverted;
  });

  it("11. ERC-1155 units minted pro-rata at funding", async function () {
    const fp = await setupInvoice();
    await fundInvoice(fp, [[investorA, 3_800], [investorB, 5_700]]);
    const tokenId = await token.tokenIdOf(fp);
    expect(tokenId).to.be.gt(0);
    expect(await token.balanceOf(investorA.address, tokenId)).to.equal(USDC(3_800));
    expect(await token.balanceOf(investorB.address, tokenId)).to.equal(USDC(5_700));
    expect(await token.getFunction("totalSupply(uint256)")(tokenId)).to.equal(USDC(9_500));
  });

  it("12. participation tokens cannot be transferred after funding", async function () {
    const fp = await setupInvoice();
    await fundInvoice(fp, [[investorA, 9_500]]);
    const tokenId = await token.tokenIdOf(fp);
    await expect(
      token.connect(investorA).safeTransferFrom(investorA.address, investorB.address, tokenId, 1, "0x")
    ).to.be.reverted; // TransfersLocked
  });

  it("13. proportional repayment: A 40% → 4000, B 60% → 6000 of 10000", async function () {
    const fp = await setupInvoice();
    await fundInvoice(fp, [[investorA, 3_800], [investorB, 5_700]]);

    const aBefore = await usdc.balanceOf(investorA.address);
    const bBefore = await usdc.balanceOf(investorB.address);

    // debtor repays full face value 10,000
    await repayment.connect(debtor).repay(fp, USDC(10_000));
    expect(Number(await statusOf(fp))).to.equal(ST.Settled);

    await repayment.connect(investorA).claim(fp);
    await repayment.connect(investorB).claim(fp);

    // A: 3800/9500 * 10000 = 4000 ; B: 5700/9500 * 10000 = 6000
    expect(await usdc.balanceOf(investorA.address)).to.equal(aBefore + USDC(4_000));
    expect(await usdc.balanceOf(investorB.address)).to.equal(bBefore + USDC(6_000));
  });

  it("14. double-claim is impossible", async function () {
    const fp = await setupInvoice();
    await fundInvoice(fp, [[investorA, 9_500]]);
    await repayment.connect(debtor).repay(fp, USDC(10_000));
    await repayment.connect(investorA).claim(fp);
    const bal = await usdc.balanceOf(investorA.address);
    await expect(repayment.connect(investorA).claim(fp)).to.be.reverted; // NothingToClaim
    expect(await usdc.balanceOf(investorA.address)).to.equal(bal);
  });

  it("15. partial repayment distributes only recovered funds", async function () {
    const fp = await setupInvoice();
    await fundInvoice(fp, [[investorA, 4_750], [investorB, 4_750]]);
    // debtor repays only 5,000 of 10,000
    await repayment.connect(debtor).repay(fp, USDC(5_000));
    await repayment.connect(investorA).claim(fp);
    await repayment.connect(investorB).claim(fp);
    // each gets 50% of recovered 5000 = 2500
    const aClaimed = await repayment.claimed(fp, investorA.address);
    const bClaimed = await repayment.claimed(fp, investorB.address);
    expect(aClaimed).to.equal(USDC(2_500));
    expect(bClaimed).to.equal(USDC(2_500));
  });

  it("16-17. dispute suspends settlement; no auto-settle while disputed", async function () {
    const fp = await setupInvoice();
    await fundInvoice(fp, [[investorA, 9_500]]);
    const evidence = ethers.id("evidence-doc");
    await disputes.connect(investorA).raiseDispute(fp, evidence);
    expect(Number(await statusOf(fp))).to.equal(ST.Disputed);

    // repayment blocked during dispute
    await expect(repayment.connect(debtor).repay(fp, USDC(1))).to.be.reverted;
    // claim blocked during dispute
    await expect(repayment.connect(investorA).claim(fp)).to.be.reverted;

    // arbitrator resumes → settlement continues
    await disputes.connect(arb).resolveDispute(fp, 0, 0); // Resolution.Resume
    expect(Number(await statusOf(fp))).to.equal(ST.Funded);
    await repayment.connect(debtor).repay(fp, USDC(10_000));
    expect(Number(await statusOf(fp))).to.equal(ST.Settled);
  });

  it("16b. dispute by non-stakeholder rejected; arbitrator-only resolution", async function () {
    const fp = await setupInvoice();
    await fundInvoice(fp, [[investorA, 9_500]]);
    await expect(disputes.connect(rando).raiseDispute(fp, ethers.id("ev"))).to.be.reverted;
    await disputes.connect(debtor).raiseDispute(fp, ethers.id("ev"));
    await expect(disputes.connect(rando).resolveDispute(fp, 0, 0)).to.be.reverted; // NotArbitrator
    await disputes.connect(arb).resolveDispute(fp, 0, 0);
    expect(Number(await statusOf(fp))).to.equal(ST.Funded);
  });

  it("17b. pre-funding dispute → RefundInvestors returns contributions", async function () {
    const fp = await setupInvoice({ target: 5_000 });
    await escrow.connect(investorA).contribute(fp, USDC(2_000));
    const before = await usdc.balanceOf(investorA.address);
    await disputes.connect(issuer).raiseDispute(fp, ethers.id("ev"));
    await disputes.connect(arb).resolveDispute(fp, 1, 0); // RefundInvestors
    expect(Number(await statusOf(fp))).to.equal(ST.Cancelled);
    expect(await usdc.balanceOf(investorA.address)).to.equal(before + USDC(2_000));
  });

  it("18. default: investors claim only recovered amount", async function () {
    const fp = await setupInvoice({ days: 30 });
    await fundInvoice(fp, [[investorA, 4_750], [investorB, 4_750]]);
    // debtor repays only 3,000 then defaults after maturity + grace
    await repayment.connect(debtor).repay(fp, USDC(3_000));
    await ethers.provider.send("evm_increaseTime", [31 * DAY + 8 * DAY]); // past maturity+grace
    await ethers.provider.send("evm_mine");
    await repayment.declareDefault(fp);
    expect(Number(await statusOf(fp))).to.equal(ST.Defaulted);

    await repayment.connect(investorA).claim(fp);
    await repayment.connect(investorB).claim(fp);
    // each 50% of 3000 = 1500
    expect(await repayment.claimed(fp, investorA.address)).to.equal(USDC(1_500));
    expect(await repayment.claimed(fp, investorB.address)).to.equal(USDC(1_500));
  });

  it("19. governance: timelocked fee change is NOT retroactive", async function () {
    // Baseline invoice with 2% fee snapshot (face 10000 → fee 200)
    const fpOld = await setupInvoice({ ref: "INV-OLD", face: 10_000, target: 9_500 });
    await fundInvoice(fpOld, [[investorA, 9_500]]);

    // New fee proposal: 5% origination fee via OZ Governor → timelock → executor.
    const params = ethers.AbiCoder.defaultAbiCoder().encode(["uint16"], [500]);
    await govFlow(3, params, "fee-5pct");

    // New invoices now snapshot 5%
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    await registry.connect(issuer).register("INV-NEW", debtor.address, USDC(10_000), USDC(9_500), mat, ethers.id("d2"));
    const fpNew = await fingerprintFor("INV-NEW");
    const tNew = await registry.invoiceTerms(fpNew);
    expect(tNew[4]).to.equal(USDC(500)); // 5% of 10000

    // OLD invoice terms untouched — immutable funding terms (Mechanism 4)
    const tOld = await registry.invoiceTerms(fpOld);
    expect(tOld[4]).to.equal(USDC(200)); // still 2%
    expect(Number(tOld[7])).to.equal(ST.Funded);
  });

  it("19b. governance cannot be executed without quorum/timelock", async function () {
    const params = ethers.AbiCoder.defaultAbiCoder().encode(["uint16"], [500]);
    const p = await proposeGovAction(3, params, "fee-early");
    await voteGov(p.proposalId);

    // too early — voting still open: queue must revert
    await expect(gov.queue(p.targets, p.values, p.calldatas, p.descHash)).to.be.reverted;

    // past voting period → queue succeeds, but timelock not elapsed
    await mineBlocks(15);
    await gov.queue(p.targets, p.values, p.calldatas, p.descHash);
    await expect(
      gov.execute(p.targets, p.values, p.calldatas, p.descHash)
    ).to.be.reverted; // timelock not ready

    // warp past timelock → executes
    await ethers.provider.send("evm_increaseTime", [3700]);
    await ethers.provider.send("evm_mine");
    await gov.execute(p.targets, p.values, p.calldatas, p.descHash);
    expect(await registry.originationFeeBps()).to.equal(500);
  });

  it("19c. executor rejects direct calls — only timelock may execute actions", async function () {
    const params = ethers.AbiCoder.defaultAbiCoder().encode(["uint16"], [700]);
    await expect(
      executor.connect(admin).executeAction(3, params)
    ).to.be.reverted; // NotTimelock
    // and a non-council member cannot emergency-pause
    await expect(executor.connect(rando).emergencyPause(1)).to.be.reverted;
    // council CAN pause (emergency brake, no vote needed)
    await executor.connect(council).emergencyPause(1);
    expect(await registry.modulePaused(1)).to.equal(true);
    await executor.connect(council).emergencyUnpause(1);
    expect(await registry.modulePaused(1)).to.equal(false);
  });

  it("19d. verifier without stake cannot verify; slashing reduces stake", async function () {
    // unstaked verifier2 has the role but no stake → verify must revert
    await registry.grantRole(await registry.VERIFIER_ROLE(), investorB.address);
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    await registry.connect(issuer).register("INV-NOSTAKE", debtor.address, USDC(100), USDC(90), mat, ethers.id("ns"));
    const fp = await fingerprintFor("INV-NOSTAKE");
    await registry.connect(issuer).confirmByIssuer(fp);
    await registry.connect(debtor).acknowledgeByDebtor(fp);
    await expect(registry.connect(investorB).verify(fp)).to.be.reverted; // StakeRequired

    // arbitrator slashes the staked verifier; stake reduced, remainder withdrawable above min
    const before = await vstake.stakeOf(verifier.address);
    await vstake.connect(arb).slash(verifier.address, USDC(400), ethers.id("false-attestation"));
    expect(await vstake.stakeOf(verifier.address)).to.equal(before - USDC(400));
    expect(await vstake.totalSlashed(verifier.address)).to.equal(USDC(400));
    // unstake below minimum still blocked
    await expect(vstake.connect(verifier).unstake(USDC(200))).to.be.reverted; // BelowMinimum
  });

  it("20. unauthorised administrative actions are rejected", async function () {
    const fp = await setupInvoice();
    await fundInvoice(fp, [[investorA, 9_500]]);

    // non-module cannot drive registry transitions
    await expect(registry.connect(rando).markFunded(fp)).to.be.reverted;
    // non-minter cannot mint participation tokens
    const tokenId = await token.tokenIdOf(fp);
    await expect(token.connect(rando).mint(fp, rando.address, 1)).to.be.reverted;
    // non-burner cannot burn
    await expect(token.connect(rando).burn(fp, investorA.address, 1)).to.be.reverted;
    // non-arbitrator cannot resolve (covered in 16b); non-governance cannot set params
    await expect(registry.connect(rando).applyGovernance(4, "0x")).to.be.reverted;
    // non-issuer cannot cancel
    await expect(registry.connect(rando).cancel(fp)).to.be.reverted;
    // non-debtor cannot repay
    await expect(repayment.connect(rando).repay(fp, USDC(1))).to.be.reverted;
  });

  it("invariant: total investor claims never exceed recovered funds", async function () {
    const fp = await setupInvoice();
    await fundInvoice(fp, [[investorA, 3_800], [investorB, 5_700]]);
    await repayment.connect(debtor).repay(fp, USDC(10_000));

    await repayment.connect(investorA).claim(fp);
    await repayment.connect(investorB).claim(fp);
    await expect(repayment.connect(investorA).claim(fp)).to.be.reverted;

    const totalClaimed = (await repayment.claimed(fp, investorA.address)) +
                         (await repayment.claimed(fp, investorB.address));
    const repaidAmount = await repayment.repaid(fp);
    expect(totalClaimed).to.be.lte(repaidAmount);
    expect(totalClaimed).to.equal(USDC(10_000));
  });

  it("invariant: contributions can never exceed the funding target", async function () {
    const fp = await setupInvoice({ target: 2_000 });
    await escrow.connect(investorA).contribute(fp, USDC(1_500));
    await expect(escrow.connect(investorB).contribute(fp, USDC(600))).to.be.reverted;
    const f = await escrow.fundingOf(fp);
    expect(f[1]).to.be.lte(USDC(2_000));
  });

  it("invariant: no settlement before funding + verification", async function () {
    // invoice only Submitted — repay must fail
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    await registry.connect(issuer).register("INV-NOVER", debtor.address, USDC(100), USDC(90), mat, ethers.id("d"));
    const fp = await fingerprintFor("INV-NOVER");
    await expect(repayment.connect(debtor).repay(fp, USDC(1))).to.be.reverted;
    // Fundraising but unfunded — still cannot repay
    const fp2 = await setupInvoice({ ref: "INV-UNFUNDED", target: 5_000 });
    await expect(repayment.connect(debtor).repay(fp2, USDC(1))).to.be.reverted;
  });
});
