/**
 * PaymentGatewayService — orchestration layer over REAL ledgers only.
 *
 *   Settlement ledger : PaymentGateway.sol on EVM (SolidityAdapter)
 *   Workflow ledger   : PaymentGateway.Model on a DAML ledger (DamlAdapter)
 *
 * There is intentionally NO mock fallback: if a ledger is not configured
 * the corresponding leg is reported as unconfigured/failed so the operator
 * sees the truth instead of silently settling on a fake ledger.
 *
 * Flow for a payment (saga):
 *   1. normalize request, compute fee quote
 *   2. create DAML PaymentRequest + FundAgreement (business obligations)
 *   3. create on-chain escrow via createPayment (funds + fee snapshot)
 *   4. persist linkage { damlContractId <-> invoiceId/txHash } in CouchDB
 */
const crypto = require("crypto");
const { SolidityAdapter } = require("./adapters/SolidityAdapter");
const { DamlAdapter } = require("./adapters/DamlAdapter");
const { computeFee } = require("./fees");

const SETTLEMENT_DEADLINE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// Adapter returned when a ledger isn't configured — every call fails loudly.
class UnconfiguredAdapter {
  constructor(name) { this.name = name; }
  async status() { return { ledger: this.name, online: false, configured: false }; }
  _fail(method) {
    const e = new Error(`${this.name} ledger not configured`);
    e.code = "NotConfigured";
    return Promise.reject(e);
  }
  createEscrow() { return this._fail("createEscrow"); }
  confirmDelivery() { return this._fail("confirmDelivery"); }
  raiseDispute() { return this._fail("raiseDispute"); }
  resolveDispute() { return this._fail("resolveDispute"); }
  expire() { return this._fail("expire"); }
  getPayment() { return this._fail("getPayment"); }
}

class PaymentGatewayService {
  /**
   * @param {object} opts
   * @param {object} opts.store       persistence (CouchDB/memory db handle)
   * @param {object} opts.settlement  optional injected settlement adapter
   * @param {object} opts.workflow    optional injected workflow adapter
   */
  constructor({ store = null, settlement = null, workflow = null } = {}) {
    this.store = store;
    this._settlement = settlement || new SolidityAdapter();
    this._workflow = workflow || new DamlAdapter();
  }

  async ledgers() {
    const [s, w] = await Promise.allSettled([
      this._settlement.status(),
      this._workflow.status(),
    ]);
    return {
      settlement: s.status === "fulfilled" && s.value.online && s.value.configured !== false
        ? this._settlement : new UnconfiguredAdapter("evm"),
      settlementStatus: s.status === "fulfilled" ? s.value : { online: false, error: s.reason?.message },
      workflow: w.status === "fulfilled" && w.value.online && w.value.configured !== false
        ? this._workflow : new UnconfiguredAdapter("daml"),
      workflowStatus: w.status === "fulfilled" ? w.value : { online: false, error: w.reason?.message },
    };
  }

  /** Fee quote for the UI (mirrors on-chain FeeEngine). */
  quote(amount, countryCode) {
    return { amount, fee: computeFee(amount, countryCode), currency: "USD" };
  }

  /** Demo faucet on the settlement ledger (transfers real test tokens). */
  async faucet(address, amount) {
    const { settlement } = await this.ledgers();
    if (typeof settlement.faucet !== "function") {
      const e = new Error("faucet not supported by active settlement ledger");
      e.code = "NotSupported";
      throw e;
    }
    return settlement.faucet(address, amount);
  }

  /**
   * Create a payment end-to-end on both real ledgers.
   * @param {object} p { buyer, merchant, amount, currency, senderCountry, deadline?, invoiceRef? }
   */
  async createPayment(p) {
    const id = crypto.randomUUID();
    const deadline = p.deadline || Date.now() + SETTLEMENT_DEADLINE_MS;
    const payment = {
      id,
      buyer: p.buyer,
      merchant: p.merchant,
      amount: Number(p.amount),
      currency: p.currency || "USD",
      senderCountry: p.senderCountry || "",
      countryCode: p.countryCode || countryCode(p.senderCountry),
      deadline,
      invoiceRef: p.invoiceRef ||
        ("INV-" + Date.now().toString(36).toUpperCase() + "-" +
         crypto.randomBytes(2).toString("hex").toUpperCase()),
    };

    const { settlement, workflow } = await this.ledgers();
    const record = {
      id,
      ...payment,
      status: "Pending",
      createdAt: new Date().toISOString(),
      legs: {},
    };

    // Leg 1 — DAML business ledger: agreement + escrow contract.
    try {
      const w = await workflow.createEscrow(payment);
      record.legs.workflow = { ledger: "daml", ref: w.damlEscrowId || w.id, ok: true };
      record.status = "Funded";
    } catch (e) {
      record.legs.workflow = { ledger: "daml", ok: false, error: e.message };
      record.status = "WorkflowFailed";
    }

    // Leg 2 — EVM settlement ledger: on-chain escrow.
    try {
      const s = await settlement.createEscrow(payment);
      record.legs.settlement = { ledger: "evm", ref: s.txHash || s.invoiceId, ok: true };
      if (record.status === "Pending" || record.status === "WorkflowFailed") record.status = "Funded";
    } catch (e) {
      record.legs.settlement = { ledger: "evm", ok: false, error: e.message };
      if (record.status === "Funded") record.status = "SettlementFailed";
    }

    await this._persist(record);
    return record;
  }

  async confirmDelivery(id) {
    const { settlement, workflow } = await this.ledgers();
    const [s, w] = await Promise.allSettled([
      settlement.confirmDelivery(id),
      workflow.confirmDelivery(id),
    ]);
    return this._recordTransition(id, { settlement: s, workflow: w }, "Released");
  }

  async raiseDispute(id, reason) {
    const reasonHash = crypto.createHash("sha256").update(String(reason || id)).digest("hex");
    const { settlement, workflow } = await this.ledgers();
    const [s, w] = await Promise.allSettled([
      settlement.raiseDispute(id, reasonHash),
      workflow.raiseDispute(id, reasonHash),
    ]);
    return this._recordTransition(id, { settlement: s, workflow: w }, "Disputed");
  }

  async resolveDispute(id, outcome, splitBps = 0) {
    const { settlement, workflow } = await this.ledgers();
    const [s, w] = await Promise.allSettled([
      settlement.resolveDispute(id, outcome, splitBps),
      workflow.resolveDispute(id, outcome, splitBps),
    ]);
    return this._recordTransition(id, { settlement: s, workflow: w }, outcome === "refund" ? "Refunded" : "Released");
  }

  async expire(id) {
    const { settlement, workflow } = await this.ledgers();
    const [s, w] = await Promise.allSettled([
      settlement.expire(id),
      workflow.expire(id),
    ]);
    return this._recordTransition(id, { settlement: s, workflow: w }, "Expired");
  }

  async getPayment(id) {
    const { settlement, workflow } = await this.ledgers();
    const [s, w] = await Promise.allSettled([settlement.getPayment(id), workflow.getPayment(id)]);
    const stored = await this._load(id);
    return {
      id,
      settlement: s.status === "fulfilled" ? s.value : { error: s.reason?.message },
      workflow: w.status === "fulfilled" ? w.value : { error: w.reason?.message },
      record: stored,
    };
  }

  async listPayments() {
    if (!this.store) return [];
    try {
      const res = await this.store.list({ include_docs: true });
      return res.rows.map((r) => r.doc).filter((d) => d && d.gateway === true);
    } catch {
      return [];
    }
  }

  async status() {
    const { settlementStatus: s, workflowStatus: w } = await this.ledgers();
    return { settlement: s, workflow: w };
  }

  // ------------------------------------------------------------ internals
  async _recordTransition(id, results, status) {
    const record = (await this._load(id)) || { id, gateway: true };
    record.status = status;
    record.legs = {
      settlement: results.settlement.status === "fulfilled"
        ? { ok: true, ref: results.settlement.value?.txHash }
        : { ok: false, error: results.settlement.reason?.message },
      workflow: results.workflow.status === "fulfilled"
        ? { ok: true }
        : { ok: false, error: results.workflow.reason?.message },
    };
    record.updatedAt = new Date().toISOString();
    await this._persist(record);
    return record;
  }

  async _persist(record) {
    record.gateway = true;
    if (!this.store) return record;
    try {
      const existing = await this.store.get(record.id).catch(() => null);
      if (existing) { record._rev = existing._rev; }
      await this.store.insert(record, record.id);
    } catch (e) {
      console.warn("[gateway] persist failed:", e.message);
    }
    return record;
  }

  async _load(id) {
    if (!this.store) return null;
    try { return await this.store.get(id); } catch { return null; }
  }
}

// ISO country name -> numeric code used by the on-chain fee tiers.
const COUNTRY_CODES = { USA: 840, "UNITED STATES": 840, UK: 826, "UNITED KINGDOM": 826, INDIA: 356, JAPAN: 392, GERMANY: 276, FRANCE: 250, DEFAULT: 0 };
function countryCode(name) {
  return COUNTRY_CODES[(name || "").toUpperCase()] ?? COUNTRY_CODES.DEFAULT;
}

module.exports = { PaymentGatewayService, UnconfiguredAdapter, countryCode, SETTLEMENT_DEADLINE_MS };
