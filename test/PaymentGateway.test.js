const { expect } = require("chai");
const { ethers } = require("hardhat");

const DECIMALS = 6;
const SUPPLY = 1_000_000n * 10n ** BigInt(DECIMALS);

async function fixture() {
  const [admin, feeRecipient, buyer, merchant, resolver, other] = await ethers.getSigners();

  const Token = await ethers.getContractFactory("MockUSDC");
  const token = await Token.deploy("Mock USD Coin", "mUSDC", DECIMALS, SUPPLY);
  await token.waitForDeployment();

  const Gateway = await ethers.getContractFactory("PaymentGateway");
  const gateway = await Gateway.deploy(admin.address, feeRecipient.address);
  await gateway.waitForDeployment();

  // fund buyer
  await token.transfer(buyer.address, 10_000n * 10n ** BigInt(DECIMALS));
  await token.connect(buyer).approve(gateway.target, ethers.MaxUint256);

  return { admin, feeRecipient, buyer, merchant, resolver, other, token, gateway };
}

const DAY = 24 * 60 * 60;

// Use chain time, not wall-clock time: evm_increaseTime persists across tests.
async function chainDeadline(offsetSeconds) {
  const block = await ethers.provider.getBlock("latest");
  return BigInt(block.timestamp + offsetSeconds);
}

async function createPayment(gateway, buyer, token, merchant, amount, deadlineOffset = DAY) {
  const deadline = await chainDeadline(deadlineOffset);
  const invoiceId = ethers.id(`inv-${Math.random()}`);
  const tx = await gateway.connect(buyer).createPayment(
    invoiceId, merchant.address, token.target, amount, deadline, 840 // USA
  );
  return { invoiceId, tx, deadline };
}

describe("PaymentGateway", function () {
  it("creates a payment, snapshots fee, and escrows funds", async function () {
    const { buyer, merchant, token, gateway, feeRecipient } = await fixture();
    const amount = 1000n * 10n ** BigInt(DECIMALS);
    const { invoiceId, tx } = await createPayment(gateway, buyer, token, merchant, amount);

    const p = await gateway.getPayment(invoiceId);
    expect(p.buyer).to.equal(buyer.address);
    expect(p.merchant).to.equal(merchant.address);
    expect(p.amount).to.equal(amount);
    expect(p.feeAmount).to.equal((amount * 25n) / 10_000n); // 0.25%
    expect(p.status).to.equal(1); // Funded

    await expect(tx).to.emit(gateway, "PaymentCreated")
      .withArgs(invoiceId, buyer.address, merchant.address, token.target, amount, p.feeAmount, p.deadline);

    expect(await token.balanceOf(gateway.target)).to.equal(amount);
    expect(await gateway.escrowedBalance(token.target)).to.equal(amount);
  });

  it("rejects duplicate invoice ids (idempotency)", async function () {
    const { buyer, merchant, token, gateway } = await fixture();
    const amount = 100n * 10n ** BigInt(DECIMALS);
    const deadline = await chainDeadline(DAY);
    const invoiceId = ethers.id("dup");
    await gateway.connect(buyer).createPayment(invoiceId, merchant.address, token.target, amount, deadline, 0);
    await expect(
      gateway.connect(buyer).createPayment(invoiceId, merchant.address, token.target, amount, deadline, 0)
    ).to.be.revertedWithCustomError(gateway, "PaymentExists");
  });

  it("releases net-of-fee to merchant on confirmDelivery", async function () {
    const { buyer, merchant, token, gateway, feeRecipient } = await fixture();
    const amount = 1000n * 10n ** BigInt(DECIMALS);
    const { invoiceId } = await createPayment(gateway, buyer, token, merchant, amount);

    const fee = (amount * 25n) / 10_000n;
    const net = amount - fee;

    const mBefore = await token.balanceOf(merchant.address);
    const fBefore = await token.balanceOf(feeRecipient.address);
    await gateway.connect(merchant).confirmDelivery(invoiceId);

    expect(await token.balanceOf(merchant.address)).to.equal(mBefore + net);
    expect(await token.balanceOf(feeRecipient.address)).to.equal(fBefore + fee);
    expect(await gateway.escrowedBalance(token.target)).to.equal(0);
    expect(await gateway.totalFeesCollected()).to.equal(fee);

    const p = await gateway.getPayment(invoiceId);
    expect(p.status).to.equal(2); // Released
  });

  it("only the merchant may confirm delivery", async function () {
    const { buyer, merchant, other, token, gateway } = await fixture();
    const { invoiceId } = await createPayment(gateway, buyer, token, merchant, 100n * 10n ** 6n);
    await expect(
      gateway.connect(other).confirmDelivery(invoiceId)
    ).to.be.revertedWithCustomError(gateway, "NotParty");
  });

  it("buyer can raise a dispute; resolver refunds in full", async function () {
    const { admin, buyer, merchant, token, gateway } = await fixture();
    const amount = 500n * 10n ** BigInt(DECIMALS);
    const { invoiceId } = await createPayment(gateway, buyer, token, merchant, amount);

    const reason = ethers.id("goods-not-received");
    await gateway.connect(buyer).raiseDispute(invoiceId, reason);
    let p = await gateway.getPayment(invoiceId);
    expect(p.status).to.equal(3); // Disputed

    const bBefore = await token.balanceOf(buyer.address);
    await gateway.connect(admin).resolveDispute(invoiceId, 2, 0); // RefundBuyer
    expect(await token.balanceOf(buyer.address)).to.equal(bBefore + amount);

    p = await gateway.getPayment(invoiceId);
    expect(p.status).to.equal(4); // Refunded
  });

  it("split resolution pays buyer share, merchant remainder minus fee", async function () {
    const { admin, buyer, merchant, token, gateway, feeRecipient } = await fixture();
    const amount = 1000n * 10n ** BigInt(DECIMALS);
    const { invoiceId } = await createPayment(gateway, buyer, token, merchant, amount);
    await gateway.connect(buyer).raiseDispute(invoiceId, ethers.id("partial"));

    const fee = (amount * 25n) / 10_000n;
    const buyerShare = amount / 2n;
    const merchantGross = amount - buyerShare;
    const merchantNet = merchantGross - fee;

    const bB = await token.balanceOf(buyer.address);
    const mB = await token.balanceOf(merchant.address);
    const fB = await token.balanceOf(feeRecipient.address);

    await gateway.connect(admin).resolveDispute(invoiceId, 3, 5000); // Split, 50%

    expect(await token.balanceOf(buyer.address)).to.equal(bB + buyerShare);
    expect(await token.balanceOf(merchant.address)).to.equal(mB + merchantNet);
    expect(await token.balanceOf(feeRecipient.address)).to.equal(fB + fee);
    expect(await gateway.escrowedBalance(token.target)).to.equal(0);
  });

  it("non-resolver cannot resolve disputes", async function () {
    const { buyer, merchant, other, token, gateway } = await fixture();
    const { invoiceId } = await createPayment(gateway, buyer, token, merchant, 100n * 10n ** 6n);
    await gateway.connect(buyer).raiseDispute(invoiceId, ethers.id("x"));
    await expect(
      gateway.connect(other).resolveDispute(invoiceId, 1, 0)
    ).to.be.revertedWithCustomError(gateway, "NotResolver");
  });

  it("permissionless expiry refunds buyer after deadline", async function () {
    const { buyer, merchant, other, token, gateway } = await fixture();
    const amount = 250n * 10n ** BigInt(DECIMALS);
    const deadline = await chainDeadline(10); // 10s
    const invoiceId = ethers.id("expiring");
    await gateway.connect(buyer).createPayment(invoiceId, merchant.address, token.target, amount, deadline, 0);

    await expect(gateway.connect(other).expirePayment(invoiceId))
      .to.be.revertedWithCustomError(gateway, "DeadlineNotPassed");

    await ethers.provider.send("evm_increaseTime", [11]);
    await ethers.provider.send("evm_mine");

    const bBefore = await token.balanceOf(buyer.address);
    await gateway.connect(other).expirePayment(invoiceId);
    expect(await token.balanceOf(buyer.address)).to.equal(bBefore + amount);
  });

  it("buyer can cancel before deadline", async function () {
    const { buyer, merchant, token, gateway } = await fixture();
    const amount = 100n * 10n ** BigInt(DECIMALS);
    const { invoiceId } = await createPayment(gateway, buyer, token, merchant, amount);
    await gateway.connect(buyer).cancelPayment(invoiceId);
    const p = await gateway.getPayment(invoiceId);
    expect(p.status).to.equal(4); // Refunded
  });

  it("jurisdiction override changes fee rate", async function () {
    const { admin, buyer, merchant, token, gateway } = await fixture();
    // India (356) override = 1% = 100 bps via timelocked change
    const tx = await gateway.proposeFeeChange(100, 356, 100);
    const receipt = await tx.wait();
    const log = receipt.logs.find((l) => l.fragment && l.fragment.name === "FeeChangeProposed");
    const changeId = log.args.changeId;
    await ethers.provider.send("evm_increaseTime", [49 * 3600]);
    await ethers.provider.send("evm_mine");
    await gateway.applyFeeChange(changeId);

    const amount = 1000n * 10n ** BigInt(DECIMALS);
    const deadline = await chainDeadline(DAY);
    const invoiceId = ethers.id("india-fee");
    await gateway.connect(buyer).createPayment(invoiceId, merchant.address, token.target, amount, deadline, 356);
    const p = await gateway.getPayment(invoiceId);
    expect(p.feeAmount).to.equal(amount / 100n); // 1%
  });

  it("fee changes are timelocked", async function () {
    const { gateway } = await fixture();
    const tx = await gateway.proposeFeeChange(50, 356, 50);
    const receipt = await tx.wait();
    const log = receipt.logs.find((l) => l.fragment && l.fragment.name === "FeeChangeProposed");
    await expect(gateway.applyFeeChange(log.args.changeId))
      .to.be.revertedWithCustomError(gateway, "FeeChangeTooSoon");
  });

  it("pausing blocks new payments", async function () {
    const { admin, buyer, merchant, token, gateway } = await fixture();
    await gateway.connect(admin).pause();
    await expect(createPayment(gateway, buyer, token, merchant, 100n)).to.be.reverted;
  });

  it("compliance freeze routes through dispute resolution", async function () {
    const { admin, buyer, merchant, token, gateway } = await fixture();
    const amount = 300n * 10n ** BigInt(DECIMALS);
    const { invoiceId } = await createPayment(gateway, buyer, token, merchant, amount);
    await gateway.freezeForCompliance(invoiceId, ethers.id("aml-hold"));
    const p = await gateway.getPayment(invoiceId);
    expect(p.status).to.equal(3); // Disputed
    await gateway.connect(admin).resolveDispute(invoiceId, 2, 0);
    const p2 = await gateway.getPayment(invoiceId);
    expect(p2.status).to.equal(4);
  });

  it("rejects self-payment and zero amount", async function () {
    const { buyer, merchant, token, gateway } = await fixture();
    const deadline = await chainDeadline(DAY);
    await expect(
      gateway.connect(buyer).createPayment(ethers.id("self"), buyer.address, token.target, 100n, deadline, 0)
    ).to.be.revertedWithCustomError(gateway, "SelfPayment");
    await expect(
      gateway.connect(buyer).createPayment(ethers.id("zero"), merchant.address, token.target, 0, deadline, 0)
    ).to.be.revertedWithCustomError(gateway, "ZeroAmount");
  });
});
