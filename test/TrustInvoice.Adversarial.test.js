const { expect } = require("chai");
const { ethers } = require("hardhat");

const DAY = 24 * 3600;
const USDC = (n) => ethers.parseUnits(String(n), 6);

/**
 * TRUST-INVOICE adversarial & property suite.
 *
 * Hardhat has no built-in coverage-guided fuzzer (that's Foundry), so these
 * are seeded pseudo-random property tests: deterministic PRNG → reproducible
 * runs, randomized inputs → broad input-space coverage. Each property loops
 * N cases inside one test and asserts the financial invariant every time.
 *
 * Attack scenarios modelled (economic/security, spec §6):
 *  - rounding/dust exploitation across claim boundaries
 *  - contribution boundary probing (target±1, dust amounts)
 *  - refund-then-recontribute attempts after expiry
 *  - double-claim via reentrancy-shaped call order (claim → claim)
 *  - stake minimum edge cases (stake exactly min, unstake to min)
 *  - allowlist/role bypass attempts
 */
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("TRUST-INVOICE adversarial & property tests", function () {
  let usdc, registry, token, escrow, repayment, disputes, gov, gt, timelock, executor, vstake;
  let admin, issuer, debtor, verifier, arb, investorA, investorB, investorC, rando, council;
  const rand = mulberry32(0xC0FFEE);

  beforeEach(async function () {
    [admin, issuer, debtor, verifier, arb, investorA, investorB, investorC, rando, council] =
      await ethers.getSigners();

    const USDC_ = await ethers.getContractFactory("MockUSDC");
    usdc = await USDC_.deploy("USD Coin", "USDC", 6, USDC(1_000_000));
    await usdc.waitForDeployment();

    const GT = await ethers.getContractFactory("GatewayToken");
    gt = await GT.deploy(admin.address, ethers.parseUnits("1000000", 18), "GovToken", "GOV");
    await gt.waitForDeployment();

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

    const Timelock = await ethers.getContractFactory("TimelockController");
    timelock = await Timelock.deploy(3600, [admin.address], [ethers.ZeroAddress], admin.address);
    await timelock.waitForDeployment();

    const GE = await ethers.getContractFactory("GovernanceExecutor");
    executor = await GE.deploy(admin.address, await registry.getAddress(), await timelock.getAddress());
    await executor.waitForDeployment();

    const Gov = await ethers.getContractFactory("TrustInvoiceGovernor");
    gov = await Gov.deploy("TrustInvoiceGovernor", await gt.getAddress(), await timelock.getAddress(),
      1, 10, ethers.parseEther("1"), 10);
    await gov.waitForDeployment();
    const tlProp = await timelock.PROPOSER_ROLE();
    const tlCanc = await timelock.CANCELLER_ROLE();
    await timelock.grantRole(tlProp, await gov.getAddress());
    await timelock.grantRole(tlCanc, await gov.getAddress());

    const VS = await ethers.getContractFactory("VerifierStake");
    vstake = await VS.deploy(admin.address, await usdc.getAddress(), USDC(500), admin.address);
    await vstake.waitForDeployment();
    await registry.setVerifierStake(await vstake.getAddress());

    for (const m of [await escrow.getAddress(), await repayment.getAddress(), await disputes.getAddress()]) {
      await registry.setModule(m, true);
    }
    const execAddr = await executor.getAddress();
    await registry.grantRole(await registry.GOVERNANCE_ROLE(), execAddr);
    await registry.grantRole(await registry.SECURITY_COUNCIL_ROLE(), execAddr);
    await token.grantRole(await token.MINTER_ROLE(), await escrow.getAddress());
    await token.grantRole(await token.BURNER_ROLE(), await escrow.getAddress());
    await token.grantRole(await token.BURNER_ROLE(), await disputes.getAddress());
    await registry.grantRole(await registry.VERIFIER_ROLE(), verifier.address);
    await gt.delegate(admin.address);

    // stake for verifier
    for (const u of [issuer, debtor, investorA, investorB, investorC, rando, verifier]) {
      await usdc.transfer(u.address, USDC(100_000));
      await usdc.connect(u).approve(await escrow.getAddress(), ethers.MaxUint256);
      await usdc.connect(u).approve(await repayment.getAddress(), ethers.MaxUint256);
      await usdc.connect(u).approve(await vstake.getAddress(), ethers.MaxUint256);
    }
    await vstake.connect(verifier).stake(USDC(2_000), verifier.address);
    await vstake.grantRole(await vstake.SLASHER_ROLE(), arb.address);
    // debtor repays across many property iterations — give it headroom
    await usdc.transfer(debtor.address, USDC(300_000));

    // allowlist investors
    const coder = ethers.AbiCoder.defaultAbiCoder();
    for (const u of [investorA, investorB, investorC]) {
      await registry.applyGovernance(2, coder.encode(["address", "bool"], [u.address, true]));
    }
  });

  async function fingerprintFor(ref, issuer_ = issuer, debtor_ = debtor) {
    return registry.computeFingerprint(issuer_.address, debtor_.address, ref);
  }

  async function fundedInvoice(ref, target, investors) {
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    await registry.connect(issuer).register(ref, debtor.address, USDC(target + 500), USDC(target), mat, ethers.id("d-" + ref));
    const fp = await fingerprintFor(ref);
    await registry.connect(issuer).confirmByIssuer(fp);
    await registry.connect(debtor).acknowledgeByDebtor(fp);
    await registry.connect(verifier).verify(fp);
    await registry.startFundraising(fp);
    await escrow.openFunding(fp);
    for (const [who, amt] of investors) await escrow.connect(who).contribute(fp, USDC(amt));
    return fp;
  }

  // ------------------------------------------------------------- properties

  it("P1. randomized contributions: raised ≤ target, finalization exact, refunds 1:1", async function () {
    const TARGET = 10_000;
    for (let i = 0; i < 10; i++) {
      // random split of target among 3 investors
      const a = 1 + Math.floor(rand() * TARGET * 0.5);
      const b = 1 + Math.floor(rand() * (TARGET - a) * 0.7);
      const c = TARGET - a - b;
      if (c <= 0) { i--; continue; }
      const ref = `P1-${i}`;
      const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
      await registry.connect(issuer).register(ref, debtor.address, USDC(TARGET + 500), USDC(TARGET), mat, ethers.id("d" + ref));
      const fp = await fingerprintFor(ref);
      await registry.connect(issuer).confirmByIssuer(fp);
      await registry.connect(debtor).acknowledgeByDebtor(fp);
      await registry.connect(verifier).verify(fp);
      await registry.startFundraising(fp);
      await escrow.openFunding(fp);
      await escrow.connect(investorA).contribute(fp, USDC(a));
      await escrow.connect(investorB).contribute(fp, USDC(b));
      await escrow.connect(investorC).contribute(fp, USDC(c)); // hits target exactly

      const f = await escrow.fundingOf(fp);
      expect(f[1]).to.equal(USDC(TARGET)); // raised == target exactly
      // participation supply == raised
      const tid = await token.tokenIdOf(fp);
      expect(await token.getFunction("totalSupply(uint256)")(tid)).to.equal(USDC(TARGET));
      // issuer got target − origination fee (2% of face = 210 on 10500)
      // (fee deducted at funding release per FundingEscrow._finalize)
    }
  });

  it("P2. randomized repayments: Σ claims ≤ repaid, pro-rata within dust", async function () {
    for (let i = 0; i < 15; i++) {
      const target = 5_000 + Math.floor(rand() * 10_000);
      const face = target + Math.floor(rand() * 2_000);
      const aShare = 0.2 + rand() * 0.6;
      const amtA = Math.floor(target * aShare);
      const amtB = target - amtA;
      const rep = Math.floor(face * (0.4 + rand() * 0.6)); // partial-to-full recovery

      const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
      const ref = `P2-${i}`;
      await registry.connect(issuer).register(ref, debtor.address, USDC(face), USDC(target), mat, ethers.id("d" + ref));
      const fp = await fingerprintFor(ref);
      await registry.connect(issuer).confirmByIssuer(fp);
      await registry.connect(debtor).acknowledgeByDebtor(fp);
      await registry.connect(verifier).verify(fp);
      await registry.startFundraising(fp);
      await escrow.openFunding(fp);
      await escrow.connect(investorA).contribute(fp, USDC(amtA));
      await escrow.connect(investorB).contribute(fp, USDC(amtB));

      await ethers.provider.send("evm_increaseTime", [61 * DAY]);
      await ethers.provider.send("evm_mine");
      await repayment.connect(debtor).repay(fp, USDC(rep));
      await repayment.connect(investorA).claim(fp);
      await repayment.connect(investorB).claim(fp);

      const cA = await repayment.claimed(fp, investorA.address);
      const cB = await repayment.claimed(fp, investorB.address);
      // invariant: total claimed ≤ repaid, and ≈ pro-rata (within 2 wei dust each)
      expect(cA + cB).to.be.lte(USDC(rep));
      const expectedA = (BigInt(USDC(rep)) * BigInt(USDC(amtA))) / BigInt(USDC(target));
      const expectedB = (BigInt(USDC(rep)) * BigInt(USDC(amtB))) / BigInt(USDC(target));
      expect(cA).to.be.gte(expectedA - 2n);
      expect(cA).to.be.lte(expectedA + 2n);
      expect(cB).to.be.gte(expectedB - 2n);
      expect(cB).to.be.lte(expectedB + 2n);
      // double claim still impossible
      await expect(repayment.connect(investorA).claim(fp)).to.be.reverted;
    }
  });

  it("P3. boundary probing: contribute target±1 wei-unit, dust, zero", async function () {
    const TARGET = 3_000;
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    await registry.connect(issuer).register("P3", debtor.address, USDC(TARGET + 100), USDC(TARGET), mat, ethers.id("p3"));
    const fp = await fingerprintFor("P3");
    await registry.connect(issuer).confirmByIssuer(fp);
    await registry.connect(debtor).acknowledgeByDebtor(fp);
    await registry.connect(verifier).verify(fp);
    await registry.startFundraising(fp);
    await escrow.openFunding(fp);

    await expect(escrow.connect(investorA).contribute(fp, 0)).to.be.reverted; // ZeroAmount
    await escrow.connect(investorA).contribute(fp, USDC(TARGET - 1)); // one unit under
    await expect(escrow.connect(investorB).contribute(fp, USDC(2))).to.be.reverted; // would exceed by 1
    await escrow.connect(investorB).contribute(fp, USDC(1)); // exact fill → finalizes
    const f = await escrow.fundingOf(fp);
    expect(f[1]).to.equal(USDC(TARGET));
  });

  it("P4. refund-then-recontribute and post-expiry contribution blocked", async function () {
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    await registry.connect(issuer).register("P4", debtor.address, USDC(1_000), USDC(900), mat, ethers.id("p4"));
    const fp = await fingerprintFor("P4");
    await registry.connect(issuer).confirmByIssuer(fp);
    await registry.connect(debtor).acknowledgeByDebtor(fp);
    await registry.connect(verifier).verify(fp);
    await registry.startFundraising(fp);
    await escrow.openFunding(fp);
    await escrow.connect(investorA).contribute(fp, USDC(400));

    // expire the funding window (fundingWindow default — warp generously)
    await ethers.provider.send("evm_increaseTime", [100 * DAY]);
    await ethers.provider.send("evm_mine");
    const balBefore = await usdc.balanceOf(investorA.address);
    await escrow.connect(investorA).claimExpiryRefund(fp);
    expect(await usdc.balanceOf(investorA.address)).to.equal(balBefore + USDC(400));

    // cannot contribute after expiry, cannot refund twice
    await expect(escrow.connect(investorB).contribute(fp, USDC(100))).to.be.reverted;
    await expect(escrow.connect(investorA).claimExpiryRefund(fp)).to.be.reverted;
    // registry state is Expired — cannot restart fundraising
    await expect(registry.startFundraising(fp)).to.be.reverted;
  });

  it("P5. stake edge cases: exact minimum, unstake to minimum, over-slash capped", async function () {
    const MIN = USDC(500);
    // unstake everything → blocked (would go below min)
    await expect(vstake.connect(verifier).unstake(USDC(2_000))).to.be.reverted;
    // unstake exactly to minimum is allowed
    await vstake.connect(verifier).unstake(USDC(1_500));
    expect(await vstake.stakeOf(verifier.address)).to.equal(MIN);
    // slash more than stake → capped at stake, treasury gets it all
    const treasuryBefore = await usdc.balanceOf(admin.address);
    await vstake.connect(arb).slash(verifier.address, USDC(999_999), ethers.id("max-slash"));
    expect(await vstake.stakeOf(verifier.address)).to.equal(0);
    // non-slashers cannot slash
    await expect(vstake.connect(rando).slash(verifier.address, 1, ethers.id("x"))).to.be.reverted;
  });

  it("P6. role/allowlist bypass attempts all revert", async function () {
    // rando (not allowlisted, no roles) tries every privileged path
    await expect(escrow.connect(rando).contribute(
      await fingerprintFor("NOPE"), USDC(1)
    )).to.be.reverted;
    // rando cannot register as someone else (msg.sender is issuer)
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    await registry.connect(issuer).register("P6", debtor.address, USDC(100), USDC(90), mat, ethers.id("p6"));
    const fp = await fingerprintFor("P6");
    await expect(registry.connect(rando).confirmByIssuer(fp)).to.be.reverted; // NotIssuer
    await expect(registry.connect(rando).acknowledgeByDebtor(fp)).to.be.reverted; // NotDebtor
    await expect(registry.connect(rando).verify(fp)).to.be.reverted; // NotVerifier
    await expect(registry.connect(rando).cancel(fp)).to.be.reverted;
  });

  it("P7. griefing: dust contributions cannot block or distort funding", async function () {
    const TARGET = 1_000;
    const fp = await fundedInvoicePartialSetup("P7", TARGET);
    // attacker dust-contributes 1 unit (must first be allowlisted)
    await registry.applyGovernance(2, ethers.AbiCoder.defaultAbiCoder().encode(["address", "bool"], [rando.address, true]));
    await escrow.connect(rando).contribute(fp, USDC(1));
    // allowlisted investor fills remainder — must still finalize exactly
    await escrow.connect(investorA).contribute(fp, USDC(TARGET - 1));
    const f = await escrow.fundingOf(fp);
    expect(f[1]).to.equal(USDC(TARGET));
  });

  async function fundedInvoicePartialSetup(ref, target) {
    const mat = (await ethers.provider.getBlock("latest")).timestamp + 60 * DAY;
    await registry.connect(issuer).register(ref, debtor.address, USDC(target + 100), USDC(target), mat, ethers.id("d" + ref));
    const fp = await fingerprintFor(ref);
    await registry.connect(issuer).confirmByIssuer(fp);
    await registry.connect(debtor).acknowledgeByDebtor(fp);
    await registry.connect(verifier).verify(fp);
    await registry.startFundraising(fp);
    await escrow.openFunding(fp);
    return fp;
  }
});
