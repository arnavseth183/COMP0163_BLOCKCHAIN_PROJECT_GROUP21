try { process.loadEnvFile(); } catch { /* .env optional */ }
const { expect } = require("chai");
const { ethers } = require("ethers");
const { PaymentGatewayService, countryCode } = require("../gateway/PaymentGatewayService");

// End-to-end service tests against the REAL local EVM ledger.
// Requires: `npx hardhat node` running on :8545 with contracts deployed
// (see README). Skips automatically when the node is unreachable.

const RPC = process.env.EVM_RPC_URL || "http://127.0.0.1:8545";
const GATEWAY = process.env.GATEWAY_ADDRESS;
const TOKEN = process.env.TOKEN_ADDRESS;
const KEY = process.env.RELAYER_PRIVATE_KEY;
const MERCHANT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // hardhat acct #1

const provider = new ethers.JsonRpcProvider(RPC);
const wallet = KEY ? new ethers.Wallet(KEY, provider) : null;

const ERC20_ABI = ["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"];

async function nodeUp() {
  try { await provider.getBlockNumber(); return true; } catch { return false; }
}

describe("PaymentGatewayService (real EVM ledger)", function () {
  this.timeout(60000);
  let svc, token;

  before(async function () {
    if (!(await nodeUp()) || !GATEWAY || !TOKEN || !KEY) this.skip();
    token = new ethers.Contract(TOKEN, ERC20_ABI, provider);
    svc = new PaymentGatewayService({}); // real adapters from env
  });

  it("reports the live settlement ledger in /status", async function () {
    const status = await svc.status();
    expect(status.settlement.online).to.equal(true);
    expect(status.settlement.configured).to.equal(true);
    expect(status.settlement.gateway).to.equal(GATEWAY);
  });

  it("creates a real on-chain escrow payment", async function () {
    const rec = await svc.createPayment({
      buyer: "buyer@example.com",
      merchant: MERCHANT,
      amount: 25,
      senderCountry: "India",
      invoiceRef: "e2e-1",
    });

    expect(rec.legs.settlement.ok).to.equal(true);
    expect(rec.legs.settlement.ref).to.match(/^0x[0-9a-f]{64}$/); // tx hash

    const detail = await svc.getPayment(rec.id);
    expect(detail.settlement.status).to.equal("Funded");
    expect(detail.settlement.merchant.toLowerCase()).to.equal(MERCHANT.toLowerCase());
  });

  it("releases funds to the merchant minus fee on confirm", async function () {
    const rec = await svc.createPayment({
      buyer: "buyer@example.com", merchant: MERCHANT, amount: 100, senderCountry: "USA",
    });
    const mBefore = await token.balanceOf(MERCHANT);

    const done = await svc.confirmDelivery(rec.id);
    expect(done.status).to.equal("Released");

    const detail = await svc.getPayment(rec.id);
    expect(detail.settlement.status).to.equal("Released");
    const fee = BigInt(detail.settlement.feeAmount);
    const net = 100n * 10n ** 6n - fee; // 6 decimals
    expect(await token.balanceOf(MERCHANT)).to.equal(mBefore + net);
  });

  it("raises and resolves a dispute on-chain", async function () {
    const rec = await svc.createPayment({
      buyer: "buyer@example.com", merchant: MERCHANT, amount: 40, senderCountry: "USA",
    });
    await svc.raiseDispute(rec.id, "damaged goods");

    let detail = await svc.getPayment(rec.id);
    expect(detail.settlement.status).to.equal("Disputed");

    await svc.resolveDispute(rec.id, "refund", 0);
    detail = await svc.getPayment(rec.id);
    expect(detail.settlement.status).to.equal("Refunded");
  });

  it("faucet transfers real tokens", async function () {
    const res = await svc.faucet(MERCHANT, 10);
    expect(res.txHash).to.match(/^0x/);
  });

  it("rejects non-address merchants", async function () {
    const rec = await svc.createPayment({
      buyer: "b", merchant: "not-an-address", amount: 1, senderCountry: "USA",
    });
    expect(rec.legs.settlement.ok).to.equal(false);
    expect(rec.legs.settlement.error).to.match(/valid EVM address/);
  });

  it("fee quotes match on-chain fee engine tiers", function () {
    // India = 100bps -> ceil(1000*100/10000)=10 ; USA = 25bps -> ceil(1000*25/10000)=3
    expect(svc.quote(1000, countryCode("India")).fee).to.equal(10);
    expect(svc.quote(1000, countryCode("USA")).fee).to.equal(3);
  });
});
