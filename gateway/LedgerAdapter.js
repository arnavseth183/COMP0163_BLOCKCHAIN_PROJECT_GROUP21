/**
 * Ledger adapter interface.
 *
 * Every adapter implements the same contract so the gateway service can
 * orchestrate a DAML business ledger and an EVM settlement ledger
 * interchangeably (or fall back to the in-memory mock for demos/tests).
 *
 * All methods are async and return plain JSON-serialisable objects.
 */
class LedgerAdapter {
  /** @returns {Promise<object>} health/status info */
  async status() {
    throw new Error("status() not implemented");
  }

  /**
   * Create a payment agreement + escrow on this ledger.
   * @param {object} payment normalized payment descriptor (see service.js)
   */
  async createEscrow(payment) {
    throw new Error("createEscrow() not implemented");
  }

  /** Confirm delivery / release funds to merchant (minus fee). */
  async confirmDelivery(paymentId) {
    throw new Error("confirmDelivery() not implemented");
  }

  /** Raise a dispute, freezing escrow. */
  async raiseDispute(paymentId, reasonHash) {
    throw new Error("raiseDispute() not implemented");
  }

  /** Resolve a dispute: outcome in {"release","refund","split"}, splitBps optional. */
  async resolveDispute(paymentId, outcome, splitBps = 0) {
    throw new Error("resolveDispute() not implemented");
  }

  /** Permissionless expiry after deadline. */
  async expire(paymentId) {
    throw new Error("expire() not implemented");
  }

  /** Fetch current payment state. */
  async getPayment(paymentId) {
    throw new Error("getPayment() not implemented");
  }
}

module.exports = { LedgerAdapter };
