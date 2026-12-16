const { expect } = require("chai");
const { ethers } = require("hardhat");

const YEAR = 365 * 24 * 3600;

describe("Extended protocol contracts", function () {
  let token, admin, alice, bob, carol;

  beforeEach(async function () {
    [admin, alice, bob, carol] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockUSDC");
    token = await T.deploy("Mock USD Coin", "mUSDC", 6, ethers.parseUnits("1000000", 6));
    // fund test users
    for (const u of [alice, bob, carol]) {
      await token.transfer(u.address, ethers.parseUnits("10000", 6));
    }
  });

  // ---------------------------------------------------------- GatewayToken
  describe("GatewayToken", function () {
    it("mints, delegates, and checkpoints voting power", async function () {
      const GT = await ethers.getContractFactory("GatewayToken");
      const gt = await GT.deploy(admin.address, ethers.parseUnits("1000", 18), "GatewayToken", "GT");
      await gt.waitForDeployment();

      // admin got initial supply; delegate to self and check votes
      await gt.delegate(admin.address);
      expect(await gt.getVotes(admin.address)).to.equal(ethers.parseUnits("1000", 18));

      // transfer + delegate moves voting power at next checkpoint
      await gt.transfer(alice.address, ethers.parseUnits("400", 18));
      await gt.connect(alice).delegate(alice.address);
      expect(await gt.getVotes(alice.address)).to.equal(ethers.parseUnits("400", 18));

      // cap enforcement: MAX_SUPPLY = 10x initial
      const cap = await gt.MAX_SUPPLY();
      await expect(gt.mint(alice.address, cap)).to.be.reverted; // exceeds remaining
      await gt.mint(alice.address, cap - (await gt.totalSupply()));
      await expect(gt.mint(alice.address, 1)).to.be.revertedWithCustomError(gt, "CapExceeded");
    });

    it("pause blocks transfers but not deploy-time reads", async function () {
      const GT = await ethers.getContractFactory("GatewayToken");
      const gt = await GT.deploy(admin.address, ethers.parseUnits("100", 18), "GatewayToken", "GT");
      await gt.waitForDeployment();
      await gt.pause();
      await expect(gt.transfer(alice.address, 1)).to.be.reverted;
      await gt.unpause();
      await gt.transfer(alice.address, 1);
      expect(await gt.balanceOf(alice.address)).to.equal(1n);
    });
  });

  // ------------------------------------------------------- PaymentSplitter
  describe("PaymentSplitter", function () {
    it("splits deposits pro-rata and pays out via pull", async function () {
      const S = await ethers.getContractFactory("PaymentSplitter");
      const splitter = await S.deploy(
        await token.getAddress(),
        [alice.address, bob.address],
        [6000, 4000]
      );
      await splitter.waitForDeployment();

      await token.connect(alice).approve(await splitter.getAddress(), ethers.parseUnits("1000", 6));
      await splitter.connect(alice).deposit(ethers.parseUnits("1000", 6));

      const [, , aliceCredit] = await splitter.getPayee(0);
      const [, , bobCredit] = await splitter.getPayee(1);
      expect(aliceCredit).to.equal(ethers.parseUnits("600", 6));
      expect(bobCredit).to.equal(ethers.parseUnits("400", 6));

      const bobBefore = await token.balanceOf(bob.address);
      await splitter.connect(bob).release(bob.address);
      expect(await token.balanceOf(bob.address)).to.equal(bobBefore + ethers.parseUnits("400", 6));
    });

    it("rejects shares that do not sum to 100%", async function () {
      const S = await ethers.getContractFactory("PaymentSplitter");
      await expect(
        S.deploy(await token.getAddress(), [alice.address, bob.address], [5000, 4000])
      ).to.be.revertedWithCustomError(S, "SharesNotExhaustive");
      await expect(
        S.deploy(await token.getAddress(), [alice.address], [5000])
      ).to.be.revertedWithCustomError(S, "SharesNotExhaustive");
    });
  });

  // -------------------------------------------------------- TimelockVault
  describe("TimelockVault", function () {
    it("locks funds, releases after maturity, penalises early exit", async function () {
      const V = await ethers.getContractFactory("TimelockVault");
      const vault = await V.deploy(
        await token.getAddress(), admin.address, 1000, 30 * 24 * 3600 // 10% penalty, 30d lock
      );
      await vault.waitForDeployment();

      const amt = ethers.parseUnits("500", 6);
      await token.connect(alice).approve(await vault.getAddress(), amt);
      await vault.connect(alice).deposit(amt, 0);

      // early exit: 10% penalty to admin
      const adminBefore = await token.balanceOf(admin.address);
      const aliceBefore = await token.balanceOf(alice.address);
      await vault.connect(alice).withdraw(0);
      expect(await token.balanceOf(admin.address)).to.equal(adminBefore + ethers.parseUnits("50", 6));
      expect(await token.balanceOf(alice.address)).to.equal(aliceBefore + ethers.parseUnits("450", 6));
      expect(await vault.isSolvent()).to.be.true;
    });

    it("full release after lock with no penalty", async function () {
      const V = await ethers.getContractFactory("TimelockVault");
      const vault = await V.deploy(
        await token.getAddress(), admin.address, 1000, 3600 // 1h lock, 10% penalty
      );
      await vault.waitForDeployment();

      const amt = ethers.parseUnits("100", 6);
      await token.connect(alice).approve(await vault.getAddress(), amt);
      await vault.connect(alice).deposit(amt, 0);

      await ethers.provider.send("evm_increaseTime", [3700]);
      await ethers.provider.send("evm_mine");

      const before = await token.balanceOf(alice.address);
      await vault.connect(alice).withdraw(0);
      expect(await token.balanceOf(alice.address)).to.equal(before + amt);
    });
  });

  // -------------------------------------------------------- MilestoneEscrow
  describe("MilestoneEscrow", function () {
    it("funds, approves, claims milestones, expires remainder", async function () {
      const M = await ethers.getContractFactory("MilestoneEscrow");
      const escrow = await M.deploy(carol.address); // carol = arbitrator
      await escrow.waitForDeployment();

      const id = ethers.keccak256(ethers.toUtf8Bytes("job-1"));
      const m1 = ethers.keccak256(ethers.toUtf8Bytes("m1"));
      const m2 = ethers.keccak256(ethers.toUtf8Bytes("m2"));
      const deadline = (await ethers.provider.getBlock("latest")).timestamp + 3600;

      await token.connect(alice).approve(await escrow.getAddress(), ethers.parseUnits("1000", 6));
      await escrow.connect(alice).fund(
        id, bob.address, await token.getAddress(), ethers.parseUnits("1000", 6),
        deadline, [m1, m2], [ethers.parseUnits("400", 6), ethers.parseUnits("600", 6)]
      );

      // milestone sum mismatch is rejected at funding
      await expect(
        escrow.connect(alice).fund(
          ethers.keccak256(ethers.toUtf8Bytes("bad")), bob.address, await token.getAddress(),
          ethers.parseUnits("100", 6), deadline, [m1], [ethers.parseUnits("50", 6)]
        )
      ).to.be.revertedWithCustomError(escrow, "MilestonesMismatch");

      // approve + claim m1
      await escrow.connect(alice).approveMilestone(id, m1);
      const bobBefore = await token.balanceOf(bob.address);
      await escrow.connect(bob).claimMilestone(id, m1);
      expect(await token.balanceOf(bob.address)).to.equal(bobBefore + ethers.parseUnits("400", 6));

      // dispute on remainder -> arbitrator splits 50/50 of remaining 600
      await escrow.connect(bob).raiseDispute(id);
      await escrow.connect(carol).resolveDispute(id, ethers.parseUnits("300", 6));

      const [, , , total, released, , status] = await escrow.getEscrow(id);
      expect(total).to.equal(ethers.parseUnits("1000", 6));
      expect(released).to.equal(ethers.parseUnits("400", 6));
      expect(Number(status)).to.equal(3); // Closed
    });
  });

  // ----------------------------------------------------- RecurringPayment
  describe("RecurringPayment", function () {
    it("charges per period until maxPeriods, subscriber can cancel", async function () {
      const R = await ethers.getContractFactory("RecurringPayment");
      const rec = await R.deploy();
      await rec.waitForDeployment();

      const mid = ethers.keccak256(ethers.toUtf8Bytes("sub-1"));
      const startAt = (await ethers.provider.getBlock("latest")).timestamp + 3700; // >1h interval ok
      const amt = ethers.parseUnits("10", 6);

      await token.connect(alice).approve(await rec.getAddress(), amt * 10n);
      await rec.connect(alice).createMandate(
        mid, bob.address, await token.getAddress(), amt, 3600, 3, startAt, 0
      );

      // too early -> reverts
      await expect(rec.connect(bob).charge(mid)).to.be.revertedWithCustomError(rec, "PeriodNotElapsed");

      // warp past start, charge 3 periods
      await ethers.provider.send("evm_increaseTime", [3800]);
      await ethers.provider.send("evm_mine");
      for (let i = 0; i < 3; i++) {
        await rec.connect(bob).charge(mid);
        await ethers.provider.send("evm_increaseTime", [3700]);
        await ethers.provider.send("evm_mine");
      }
      await expect(rec.connect(bob).charge(mid)).to.be.revertedWithCustomError(rec, "MaxPeriodsReached");

      const [, , , , , charged, total, active] = await rec.getMandate(mid);
      expect(charged).to.equal(3);
      expect(total).to.equal(amt * 3n);
      expect(active).to.be.true;

      await rec.connect(alice).cancel(mid);
      const m2 = await rec.getMandate(mid);
      expect(m2.active).to.be.false;
    });
  });
});
