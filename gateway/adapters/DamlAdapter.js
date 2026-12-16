/**
 * DAML ledger adapter — talks to a DAML/Canton HTTP JSON API
 * (e.g. `daml json-api --ledger-host localhost --ledger-port 6869 --http-port 7575`).
 *
 * Uses the modern JSON API shape:
 *   POST /v1/create     { templateId, payload, meta:{actAs,readAs,commandId} }
 *   POST /v1/exercise   { templateId, contractId, choice, argument, meta }
 *   GET  /v1/parties
 *
 * Auth: Bearer JWT.  The JSON API infers acting parties from the token's
 * actAs/readAs claims; `meta.actAs` selects the subset that authorizes each
 * command.  The sandbox accepts unsigned JWTs (alg:"none") with claims
 * {sub, ledgerId, applicationId, actAs, readAs}.
 *
 * Multi-signatory rules for PaymentGateway.Model:
 *   PaymentRequest create / FundAgreement : buyer + merchant + operator
 *   ConfirmDelivery  -> MerchantPayout    : merchant + operator
 *   RaiseDispute     -> DisputeCase       : buyer + merchant + operator
 *   ResolveX         -> DisputeResolution : operator (arbitrator)
 *   ExpireEscrow     -> SettlementRecord  : buyer + merchant + operator
 *
 * Config (.env):
 *   DAML_LEDGER_URL      e.g. http://localhost:7575
 *   DAML_ACCESS_TOKEN    bearer JWT (or DAML_ACCESS_TOKEN_FILE path)
 *   DAML_LEDGER_ID       ledgerId claim   (sandbox default: "sandbox")
 *   DAML_APPLICATION_ID  applicationId claim (default: "application")
 *   DAML_PACKAGE_ID      e.g. paymentgateway-0.1.0-<hash>
 *   DAML_BUYER_PARTY / DAML_MERCHANT_PARTY / DAML_OPERATOR_PARTY /
 *   DAML_REGULATOR_PARTY / DAML_FEE_MANAGER_PARTY
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { LedgerAdapter } = require("../LedgerAdapter");

// JSON API templateId uses the bare 64-char Daml-LF package hash
// (the "name-version-hash" form exceeds the 64-char package-id limit).
const PKG_ID = process.env.DAML_PACKAGE_ID ||
  "a21ec86fbadb06b8ce71d02034ae8ea4e078cc52e6b979c842e998eabe4a37ca";
const MOD = "PaymentGateway.Model";
const templateId = (entity) => `${PKG_ID}:${MOD}:${entity}`;

const PARTY_SUFFIX = "::122016f5539f2163df75cf986c7be323df6fd9e0103dd6e934ac9103e39882ff8ef7";
const PARTIES = {
  buyer: process.env.DAML_BUYER_PARTY || `Buyer${PARTY_SUFFIX}`,
  merchant: process.env.DAML_MERCHANT_PARTY || `Merchant${PARTY_SUFFIX}`,
  operator: process.env.DAML_OPERATOR_PARTY || `GatewayOperator${PARTY_SUFFIX}`,
  regulator: process.env.DAML_REGULATOR_PARTY || `Regulator${PARTY_SUFFIX}`,
  feeManager: process.env.DAML_FEE_MANAGER_PARTY || `FeeManager${PARTY_SUFFIX}`,
};
const ALL_PARTIES = Object.values(PARTIES);

const STORE_FILE = path.join(__dirname, "..", "daml-contracts.json");

function loadStore() {
  try { return JSON.parse(fs.readFileSync(STORE_FILE, "utf8")); } catch { return {}; }
}
function saveStore(map) {
  try { fs.writeFileSync(STORE_FILE, JSON.stringify(map, null, 2)); } catch { /* non-fatal */ }
}

function accessToken() {
  if (process.env.DAML_ACCESS_TOKEN_FILE) {
    try { return fs.readFileSync(process.env.DAML_ACCESS_TOKEN_FILE, "utf8").trim(); } catch { /* fall through */ }
  }
  if (process.env.DAML_ACCESS_TOKEN) return process.env.DAML_ACCESS_TOKEN;
  // Canton sandbox accepts unsigned JWTs (--allow-insecure-tokens).  The
  // JSON API derives actAs/readAs from these claims.
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64({
    sub: "transactchain-gateway",
    ledgerId: process.env.DAML_LEDGER_ID || "sandbox",
    applicationId: process.env.DAML_APPLICATION_ID || "application",
    actAs: ALL_PARTIES,
    readAs: ALL_PARTIES,
  })}.`;
}

class DamlAdapter extends LedgerAdapter {
  constructor() {
    super();
    this.baseUrl = process.env.DAML_LEDGER_URL; // e.g. http://localhost:7575
    this.contracts = loadStore(); // requestId -> { requestCid, escrowCid, disputeCid, buyer, merchant }
  }

  isConfigured() {
    return Boolean(this.baseUrl);
  }

  _headers() {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken()}`,
    };
  }

  async _post(pathname, body) {
    const res = await fetch(`${this.baseUrl}${pathname}`, {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    if (!res.ok || (json.errors && json.errors.length)) {
      const e = new Error(`DAML ledger error ${res.status}: ${text.slice(0, 500)}`);
      e.code = "DamlLedgerError";
      e.detail = json;
      throw e;
    }
    return json;
  }

  // Map the payment's buyer/merchant strings onto allocated workflow
  // parties.  Role names and obvious hints are honoured; anything else
  // resolves by role (the demo ledger has one buyer and one merchant).
  _party(role, value) {
    const v = String(value || "").toLowerCase();
    if (v.includes("regulator")) return PARTIES.regulator;
    if (v.includes("operator") || v.includes("gateway")) return PARTIES.operator;
    if (v.includes("merchant")) return PARTIES.merchant;
    if (v.includes("buyer")) return PARTIES.buyer;
    return role === "merchant" ? PARTIES.merchant : PARTIES.buyer;
  }

  async status() {
    if (!this.isConfigured()) {
      return { ledger: "daml", online: false, configured: false, reason: "DAML_LEDGER_URL not set" };
    }
    try {
      const res = await fetch(`${this.baseUrl}/v1/parties`, { headers: this._headers() });
      const ok = res.ok;
      const parties = ok ? (await res.json()).result?.length ?? 0 : 0;
      return { ledger: "daml", online: ok, configured: true, parties };
    } catch (e) {
      return { ledger: "daml", online: false, configured: true, reason: e.message };
    }
  }

  _meta(actAs) {
    return {
      actAs,
      readAs: ALL_PARTIES,
      commandId: crypto.randomUUID(),
    };
  }

  /** Find the contractId of the first `created` event matching entityName. */
  _createdId(resp, entityName) {
    for (const ev of resp?.result?.events || []) {
      const c = ev.created;
      if (c?.contractId && (!entityName || String(c.templateId).endsWith(`:${entityName}`))) {
        return c.contractId;
      }
    }
    return resp?.result?.contractId || null;
  }

  async _exercise(contractId, entity, cname, actAs, argument) {
    return this._post("/v1/exercise", {
      templateId: templateId(entity),
      contractId,
      choice: cname,
      argument: argument === undefined ? {} : argument,
      meta: this._meta(actAs),
    });
  }

  /**
   * Create PaymentRequest (3 signatories) then exercise FundAgreement,
   * producing the PaymentEscrow contract.
   */
  async createEscrow(payment) {
    if (!this.isConfigured()) {
      const e = new Error("DamlNotConfigured"); e.code = "NotConfigured"; throw e;
    }
    const requestId = String(payment.id);
    const buyer = this._party("buyer", payment.buyer);
    const merchant = this._party("merchant", payment.merchant);
    const operator = PARTIES.operator;
    const regulator = PARTIES.regulator;
    const signatories = [buyer, merchant, operator];

    const created = await this._post("/v1/create", {
      templateId: templateId("PaymentRequest"),
      payload: {
        buyer,
        merchant,
        gatewayOperator: operator,
        regulator,
        requestId,
        invoiceRef: payment.invoiceRef || "",
        amount: Number(payment.amount).toFixed(2),
        currency: payment.currency || "USD",
        feeBpsSnapshot: 25,
        expiresAt: new Date(payment.deadline).toISOString(),
        state: "AwaitingFunding",
      },
      meta: this._meta(signatories),
    });
    const reqCid = created.result?.contractId;
    if (!reqCid) {
      const e = new Error("DAML: could not resolve PaymentRequest contract id");
      e.code = "DamlLedgerError"; e.detail = created; throw e;
    }

    // FundAgreement is controlled by buyer but creates PaymentEscrow with
    // the same 3 signatories -> all must authorize.
    const funded = await this._exercise(reqCid, "PaymentRequest", "FundAgreement", signatories);
    const escrowCid = this._createdId(funded, "PaymentEscrow");
    if (!escrowCid) {
      const e = new Error("DAML: could not resolve PaymentEscrow contract id");
      e.code = "DamlLedgerError"; e.detail = funded; throw e;
    }

    this.contracts[requestId] = { requestCid: reqCid, escrowCid, buyer, merchant };
    saveStore(this.contracts);
    return { id: requestId, damlRequestId: reqCid, damlEscrowId: escrowCid, status: "Funded" };
  }

  async confirmDelivery(paymentId) {
    const c = this.contracts[paymentId];
    const cid = c?.escrowCid;
    if (!cid) { const e = new Error("UnknownEscrow"); e.code = "UnknownEscrow"; throw e; }
    const merchant = c.merchant || PARTIES.merchant;
    const resp = await this._exercise(cid, "PaymentEscrow", "ConfirmDelivery",
      [merchant, PARTIES.operator]);
    return { id: paymentId, payoutCid: this._createdId(resp, "MerchantPayout") };
  }

  async raiseDispute(paymentId) {
    const c = this.contracts[paymentId];
    const cid = c?.escrowCid;
    if (!cid) { const e = new Error("UnknownEscrow"); e.code = "UnknownEscrow"; throw e; }
    const buyer = c.buyer || PARTIES.buyer;
    const merchant = c.merchant || PARTIES.merchant;
    const resp = await this._exercise(cid, "PaymentEscrow", "RaiseDispute",
      [buyer, merchant, PARTIES.operator]);
    const disputeCid = this._createdId(resp, "DisputeCase");
    if (disputeCid) {
      this.contracts[paymentId] = { ...this.contracts[paymentId], disputeCid };
      saveStore(this.contracts);
    }
    return { id: paymentId, disputeCid };
  }

  async resolveDispute(paymentId, outcome, splitBps = 0) {
    const c = this.contracts[paymentId];
    if (!c?.disputeCid) {
      const e = new Error("NoDisputeCase"); e.code = "NoDisputeCase"; throw e;
    }
    const choiceMap = { release: "ResolveForMerchant", refund: "ResolveForBuyer", split: "ResolveSplit" };
    const cname = choiceMap[outcome];
    if (!cname) {
      const e = new Error("InvalidOutcome"); e.code = "InvalidOutcome"; throw e;
    }
    const argument = outcome === "split" ? { splitBpsArg: Math.round(splitBps) } : {};
    const resp = await this._exercise(c.disputeCid, "DisputeCase", cname,
      [PARTIES.operator], argument);
    return { id: paymentId, resolutionCid: this._createdId(resp, "DisputeResolution") };
  }

  async expire(paymentId) {
    const c = this.contracts[paymentId];
    const cid = c?.escrowCid;
    if (!cid) { const e = new Error("UnknownEscrow"); e.code = "UnknownEscrow"; throw e; }
    // ExpireEscrow is controlled by the operator but creates a
    // SettlementRecord signed by buyer + merchant + operator.
    await this._exercise(cid, "PaymentEscrow", "ExpireEscrow",
      [c.buyer || PARTIES.buyer, c.merchant || PARTIES.merchant, PARTIES.operator]);
    return { id: paymentId };
  }

  async getPayment(paymentId) {
    const c = this.contracts[paymentId];
    return {
      id: paymentId,
      damlRequestId: c?.requestCid || null,
      damlEscrowId: c?.escrowCid || null,
      damlDisputeId: c?.disputeCid || null,
    };
  }
}

module.exports = { DamlAdapter, PARTIES, templateId };
