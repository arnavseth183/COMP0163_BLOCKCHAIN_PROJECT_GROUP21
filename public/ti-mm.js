/**
 * TRUST-INVOICE non-custodial mode — MetaMask (window.ethereum) signing.
 * The server only builds unsigned calldata (/api/ti/txdata); the user's own
 * wallet signs and broadcasts. Private keys never leave the browser.
 *
 * Requires MetaMask (or any EIP-1193 wallet) on chainId 31337 (local Hardhat).
 */
(function () {
  const state = { account: null, provider: null, active: false };

  async function connect() {
    if (!window.ethereum) throw new Error("no wallet detected — install MetaMask");
    const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
    state.account = accounts[0];
    state.provider = window.ethereum;
    state.active = true;
    // local hardhat chain
    try {
      await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x7a69" }] });
    } catch { /* user may decline; send will fail with clear error */ }
    return state.account;
  }

  async function disconnect() { state.active = false; state.account = null; }

  async function sendTx(contract, method, args) {
    const r = await fetch("/api/ti/txdata", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contract, method, args }),
    });
    const d = await r.json();
    if (!d.ok) throw new Error(d.error);
    const hash = await state.provider.request({
      method: "eth_sendTransaction",
      params: [{ from: state.account, to: d.to, data: d.data }],
    });
    return hash;
  }

  async function record(action, txHash, { fpVal = null, amount = null } = {}) {
    try {
      await fetch("/api/ti/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, fp: fpVal, amount, txHash, account: state.account }),
      });
    } catch { /* non-fatal */ }
  }

  const units = (n) => {
    // TI-USDC has 6 decimals — integer math, no floats on-chain
    const [i, f = ""] = String(n).split(".");
    return (BigInt(i) * 1000000n + BigInt((f + "000000").slice(0, 6))).toString();
  };
  const fp = () => document.getElementById("fpInput").value.trim();

  // Mirrors the server TI_ACTIONS — same contract calls, user-signed.
  const ACTIONS = {
    confirm:   () => sendTx("registry", "confirmByIssuer", [fp()]),
    ack:       () => sendTx("registry", "acknowledgeByDebtor", [fp()]),
    verify:    () => sendTx("registry", "verify", [fp()]),
    start:     () => sendTx("registry", "startFundraising", [fp()]),
    open:      () => sendTx("escrow", "openFunding", [fp()]),
    cancel:    () => sendTx("registry", "cancel", [fp()]),
    contribute: async () => {
      const amt = units(document.getElementById("contribAmt").value);
      await sendTx("usdc", "approve", [window.__tiContracts.escrow, "115792089237316195423570985008687907853269984665640564039457584007913129639935"]);
      return sendTx("escrow", "contribute", [fp(), amt]);
    },
    expire:    () => sendTx("escrow", "claimExpiryRefund", [fp()]),
    repay:     async () => {
      const amt = units(document.getElementById("repayAmt").value);
      await sendTx("usdc", "approve", [window.__tiContracts.repayment, "115792089237316195423570985008687907853269984665640564039457584007913129639935"]);
      return sendTx("repayment", "repay", [fp(), amt]);
    },
    claim:     () => sendTx("repayment", "claim", [fp()]),
    "default": () => sendTx("repayment", "declareDefault", [fp()]),
    dispute:   async () => {
      const ev = document.getElementById("evidence").value || "";
      const h = ev ? (await (await fetch("/api/ti/hash", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ input: ev }) })).json()).hash : null;
      return sendTx("disputes", "raiseDispute", [fp(), h || "0x" + "00".repeat(32)]);
    },
    resolve:   () => sendTx("disputes", "resolveDispute",
      [fp(), parseInt(document.getElementById("resolution").value), units(document.getElementById("recoveryAmt").value || 0)]),
    govVote:   (support) => sendTx("governor", "castVote",
      [document.getElementById("propId").value.trim(), support ? 1 : 0]),
    govStep:   async (step) => { // queue | execute — calldata built server-side from stored proposal
      const id = document.getElementById("propId").value.trim();
      const r = await fetch(`/api/ti/govtx/${id}/${step}`);
      const d = await r.json();
      if (!d.ok) throw new Error(d.error);
      return state.provider.request({ method: "eth_sendTransaction",
        params: [{ from: state.account, to: d.to, data: d.data }] });
    },
    stake:     () => sendTx("vstake", "stake",
      [units(document.getElementById("stakeAmt")?.value || 500), state.account]),
    fundMe:    async () => { // TI-USDC faucet is relayer-only; fall back notice
      throw new Error("faucet is custodial — use server mode for faucet");
    },
  };

  window.TI_MM = { connect, disconnect, sendTx, record, ACTIONS, get account() { return state.account; }, get active() { return state.active; } };
})();
