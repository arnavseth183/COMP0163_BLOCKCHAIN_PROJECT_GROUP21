/**
 * EVM settlement adapter — talks to the deployed PaymentGateway.sol
 * contract via ethers.  Configured through environment variables:
 *
 *   EVM_RPC_URL        e.g. http://127.0.0.1:8545 (Hardhat node)
 *   GATEWAY_ADDRESS    deployed PaymentGateway address
 *   TOKEN_ADDRESS      ERC20 used for settlement (e.g. MockUSDC)
 *   RELAYER_PRIVATE_KEY  key that submits gateway txs (holds token approval)
 */
const { ethers } = require("ethers");
const { LedgerAdapter } = require("../LedgerAdapter");

const GATEWAY_ABI = [
  "function createPayment(bytes32 invoiceId, address merchant, address token, uint256 amount, uint64 deadline, uint16 countryCode) returns (uint256)",
  "function confirmDelivery(bytes32 invoiceId)",
  "function raiseDispute(bytes32 invoiceId, bytes32 reasonHash)",
  "function resolveDispute(bytes32 invoiceId, uint8 outcome, uint16 splitBps)",
  "function expirePayment(bytes32 invoiceId)",
  "function cancelPayment(bytes32 invoiceId)",
  "function getPayment(bytes32 invoiceId) view returns (address buyer, address merchant, address token, uint256 amount, uint256 feeAmount, uint64 deadline, uint8 status)",
  "function escrowedBalance(address token) view returns (uint256)",
  "event PaymentCreated(bytes32 indexed invoiceId, address indexed buyer, address indexed merchant, address token, uint256 amount, uint256 feeAmount, uint64 deadline)",
];

const ERC20_ABI = [
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

const STATUS_BY_ENUM = ["None", "Funded", "Released", "Disputed", "Refunded", "Expired"];
const OUTCOME = { release: 1, refund: 2, split: 3 }; // DisputeOutcome enum order

class SolidityAdapter extends LedgerAdapter {
  constructor() {
    super();
    this.rpcUrl = process.env.EVM_RPC_URL;
    this.gatewayAddress = process.env.GATEWAY_ADDRESS;
    this.tokenAddress = process.env.TOKEN_ADDRESS;
    this.privateKey = process.env.RELAYER_PRIVATE_KEY;
    this.provider = null;
    this.gateway = null;
    this.token = null;
    this.wallet = null;
  }

  isConfigured() {
    return Boolean(this.rpcUrl && this.gatewayAddress && this.tokenAddress && this.privateKey);
  }

  async _connect() {
    if (this.gateway) return;
    this.provider = new ethers.JsonRpcProvider(this.rpcUrl);
    this.wallet = new ethers.Wallet(this.privateKey, this.provider);
    this.gateway = new ethers.Contract(this.gatewayAddress, GATEWAY_ABI, this.wallet);
    this.token = new ethers.Contract(this.tokenAddress, ERC20_ABI, this.wallet);
  }

  async status() {
    if (!this.isConfigured()) {
      return { ledger: "evm", online: false, configured: false, reason: "EVM_* env vars not set" };
    }
    try {
      await this._connect();
      const [block, escrowed, relayerBal] = await Promise.all([
        this.provider.getBlockNumber(),
        this.gateway.escrowedBalance(this.tokenAddress),
        this.token.balanceOf(this.wallet.address),
      ]);
      return {
        ledger: "evm", online: true, configured: true,
        chainId: (await this.provider.getNetwork()).chainId.toString(),
        block, escrowed: escrowed.toString(),
        relayer: this.wallet.address,
        relayerTokenBalance: relayerBal.toString(),
        gateway: this.gatewayAddress,
        token: this.tokenAddress,
      };
    } catch (e) {
      return { ledger: "evm", online: false, configured: true, error: e.message };
    }
  }

  async createEscrow(payment) {
    await this._connect();
    // The merchant MUST be a real EVM address — the contract pays out to it.
    if (!ethers.isAddress(payment.merchant)) {
      const e = new Error("merchant must be a valid EVM address (0x...)");
      e.code = "InvalidAddress";
      throw e;
    }
    const invoiceId = ethers.id(payment.id);
    // Anchor the deadline to CHAIN time, not wall-clock time: the local
    // Hardhat node is time-warped by deploy.js (evm_increaseTime for the
    // 48h fee timelock), so Date.now()-based deadlines can already be in
    // the past on-chain and revert with DeadlinePassed.
    const latest = await this.provider.getBlock("latest");
    const chainNowMs = Number(latest.timestamp) * 1000;
    const offsetMs = payment.deadline ? Math.max(0, payment.deadline - Date.now()) : 7 * 24 * 60 * 60 * 1000;
    const deadline = Math.floor((chainNowMs + offsetMs) / 1000); // -> unix s
    const amount = ethers.parseUnits(String(payment.amount), await this.token.decimals());
    const country = payment.countryCode || 0;

    // Ensure the relayer has approved the gateway once.
    const allowance = await this.token.allowance(this.wallet.address, this.gatewayAddress);
    if (allowance < amount) {
      const approveTx = await this._sendTx((n) =>
        this.token.approve(this.gatewayAddress, ethers.MaxUint256, { nonce: n })
      );
      await approveTx.wait();
    }

    // The relayer fronts the escrowed tokens (payment facilitator model);
    // the buyer identity is recorded in the DAML workflow leg.
    const tx = await this._sendTx((n) =>
      this.gateway.createPayment(
        invoiceId, payment.merchant, this.tokenAddress, amount, deadline, country,
        { nonce: n }
      )
    );
    const receipt = await tx.wait();
    return {
      id: payment.id,
      invoiceId,
      txHash: receipt.hash,
      payer: this.wallet.address,
      status: "Funded",
    };
  }

  /** Demo faucet: transfer mUSDC from the relayer's holdings to `to`. */
  async faucet(to, amount) {
    await this._connect();
    if (!ethers.isAddress(to)) {
      const e = new Error("faucet target must be a valid EVM address");
      e.code = "InvalidAddress";
      throw e;
    }
    const decimals = await this.token.decimals();
    const value = ethers.parseUnits(String(amount), decimals);
    const tx = await this._sendTx((n) => this.token.transfer(to, value, { nonce: n }));
    return { to, amount: amount.toString(), txHash: (await tx.wait()).hash };
  }

  /** Send test ETH (gas money) from the relayer to `to`. */
  async sendEth(to, ethAmount) {
    await this._connect();
    if (!ethers.isAddress(to)) {
      const e = new Error("recipient must be a valid EVM address");
      e.code = "InvalidAddress";
      throw e;
    }
    const tx = await this._sendTx((n) =>
      this.wallet.sendTransaction({ to, value: ethers.parseEther(String(ethAmount)), nonce: n })
    );
    return { to, txHash: (await tx.wait()).hash };
  }

  /** Transfer mUSDC from the relayer to `to` (raw token units string ok). */
  async transferToken(to, amount) {
    await this._connect();
    if (!ethers.isAddress(to)) {
      const e = new Error("recipient must be a valid EVM address");
      e.code = "InvalidAddress";
      throw e;
    }
    const decimals = await this.token.decimals();
    const value = ethers.parseUnits(String(amount), decimals);
    const tx = await this._sendTx((n) => this.token.transfer(to, value, { nonce: n }));
    return { to, txHash: (await tx.wait()).hash };
  }

  /// Serialized nonce manager — avoids ethers v6 nonce races on automining
  /// nodes (Hardhat) when txs are submitted back-to-back. Retries once with
  /// a refreshed nonce if the node reports NONCE_EXPIRED.
  async _sendTx(fn) {
    if (this._nextNonce === undefined || this._nextNonce === null) {
      this._nextNonce = await this.provider.getTransactionCount(this.wallet.address, "pending");
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const nonce = this._nextNonce;
      try {
        const tx = await fn(nonce);
        this._nextNonce = nonce + 1;
        return tx;
      } catch (e) {
        const msg = String(e?.message || e?.info?.error?.message || "");
        if (e.code === "NONCE_EXPIRED" || /nonce/i.test(msg)) {
          this._nextNonce = await this.provider.getTransactionCount(this.wallet.address, "pending");
          continue;
        }
        throw e;
      }
    }
    throw new Error("nonce retries exhausted");
  }

  async confirmDelivery(paymentId) {
    await this._connect();
    const tx = await this._sendTx((n) => this.gateway.confirmDelivery(ethers.id(paymentId), { nonce: n }));
    return { id: paymentId, txHash: (await tx.wait()).hash };
  }

  async raiseDispute(paymentId, reasonHash) {
    await this._connect();
    const tx = await this._sendTx((n) =>
      this.gateway.raiseDispute(ethers.id(paymentId), ethers.id(reasonHash || paymentId), { nonce: n })
    );
    return { id: paymentId, txHash: (await tx.wait()).hash };
  }

  async resolveDispute(paymentId, outcome, splitBps = 0) {
    await this._connect();
    const enumOutcome = OUTCOME[outcome];
    if (enumOutcome === undefined) {
      const e = new Error("InvalidOutcome"); e.code = "InvalidOutcome"; throw e;
    }
    const tx = await this._sendTx((n) =>
      this.gateway.resolveDispute(ethers.id(paymentId), enumOutcome, splitBps, { nonce: n })
    );
    return { id: paymentId, txHash: (await tx.wait()).hash };
  }

  async expire(paymentId) {
    await this._connect();
    const tx = await this._sendTx((n) => this.gateway.expirePayment(ethers.id(paymentId), { nonce: n }));
    return { id: paymentId, txHash: (await tx.wait()).hash };
  }

  async getPayment(paymentId) {
    await this._connect();
    const p = await this.gateway.getPayment(ethers.id(paymentId));
    return {
      id: paymentId,
      buyer: p.buyer,
      merchant: p.merchant,
      amount: p.amount.toString(),
      feeAmount: p.feeAmount.toString(),
      deadline: Number(p.deadline) * 1000,
      status: STATUS_BY_ENUM[Number(p.status)],
    };
  }
}

module.exports = { SolidityAdapter };
