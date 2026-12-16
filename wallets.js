/**
 * User wallet layer — every registered account gets a real EVM wallet so
 * balances and transfers settle on-chain (mUSDC, 6 decimals).
 *
 * Custodial-demo model: private keys are generated server-side, encrypted
 * at rest (AES-256-GCM keyed by SESSION_SECRET) and used to sign transfers.
 * Production would replace this with browser wallets / ERC-2771
 * meta-transactions so keys never touch the server.
 *
 * All relayer-side funding goes through SolidityAdapter so it shares the
 * adapter's serialized nonce manager (no nonce races on automine nodes).
 */
const crypto = require("crypto");
const { ethers } = require("ethers");
const { SolidityAdapter } = require("./gateway/adapters/SolidityAdapter");

const RPC_URL = process.env.EVM_RPC_URL || "http://127.0.0.1:8545";
const TOKEN_ADDRESS = process.env.TOKEN_ADDRESS;
const TREASURY_ADDRESS = process.env.TREASURY_ADDRESS || null; // fee recipient; defaults to relayer

const ERC20_ABI = [
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

let provider, adapter, decimals = 6;
const _signerQueues = new Map(); // address -> Promise (serialize per-signer txs)

async function _connect() {
  if (provider) return;
  provider = new ethers.JsonRpcProvider(RPC_URL);
  adapter = new SolidityAdapter();
  try {
    await adapter._connect();
    decimals = Number(await adapter.token.decimals());
  } catch { decimals = 6; }
}

function treasury() {
  return TREASURY_ADDRESS || adapter.wallet.address;
}

// ---- key encryption -------------------------------------------------------
function _encKey() {
  return crypto.createHash("sha256")
    .update(process.env.SESSION_SECRET || "dev-only-secret-change-me")
    .digest();
}

function encryptKey(privateKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", _encKey(), iv);
  const enc = Buffer.concat([cipher.update(privateKey.slice(2), "utf8"), cipher.final()]);
  return `${iv.toString("hex")}.${cipher.getAuthTag().toString("hex")}.${enc.toString("hex")}`;
}

function decryptKey(enc) {
  const [ivH, tagH, dataH] = String(enc).split(".");
  const decipher = crypto.createDecipheriv("aes-256-gcm", _encKey(), Buffer.from(ivH, "hex"));
  decipher.setAuthTag(Buffer.from(tagH, "hex"));
  const dec = Buffer.concat([decipher.update(Buffer.from(dataH, "hex")), decipher.final()]);
  return "0x" + dec.toString("utf8");
}

// ---- wallet lifecycle -----------------------------------------------------
/** Create a fresh wallet, fund it with gas + starter mUSDC from the relayer. */
async function createWallet(starterTokens = 10000) {
  await _connect();
  const wallet = ethers.Wallet.createRandom().connect(provider);

  // Gas: 0.5 test ETH (worthless on the local chain).
  await adapter.sendEth(wallet.address, "0.5");

  // Starter balance: real mUSDC from the relayer's holdings.
  await adapter.transferToken(wallet.address, starterTokens);

  // Starter TI-USDC for the TRUST-INVOICE protocol (best-effort — the
  // protocol contracts may not be deployed/configured).
  try {
    const ti = require("./trustinvoice");
    if (ti.isConfigured()) {
      await ti.fundUserTiUsdc({ walletAddress: wallet.address }, starterTokens);
    }
  } catch { /* TI-USDC top-up is optional */ }

  return {
    address: wallet.address,
    privateKey: wallet.privateKey, // caller encrypts before persisting
  };
}

/** Lazily provision a wallet for a legacy account that lacks one. */
async function ensureWallet(user) {
  if (user.walletAddress && user.walletKeyEnc) return user;
  const w = await createWallet();
  user.walletAddress = w.address;
  user.walletKeyEnc = encryptKey(w.privateKey);
  return user;
}

// ---- chain reads ----------------------------------------------------------
async function balanceOf(address) {
  await _connect();
  const raw = await adapter.token.balanceOf(address);
  return { raw: raw.toString(), formatted: ethers.formatUnits(raw, decimals), decimals };
}

/** Native ETH (gas) balance of a wallet, formatted in ETH. */
async function ethBalanceOf(address) {
  await _connect();
  return ethers.formatEther(await provider.getBalance(address));
}

/** Top up gas if the wallet is nearly empty (fresh chain redeploys zero it). */
async function ensureGas(address, ethAmount = 0.5, minEth = 0.01) {
  await _connect();
  const have = parseFloat(await ethBalanceOf(address)) || 0;
  if (have < minEth) {
    await adapter.sendEth(address, String(ethAmount));
    return true;
  }
  return false;
}

async function tokenInfo() {
  await _connect();
  return { address: TOKEN_ADDRESS, decimals, symbol: "mUSDC" };
}

// ---- chain writes ---------------------------------------------------------
/** Serialize transactions per signer address (nonce safety). */
function _enqueue(address, job) {
  const prev = _signerQueues.get(address) || Promise.resolve();
  const next = prev.then(job, job);
  _signerQueues.set(address, next.catch(() => {}));
  return next;
}

/**
 * Send `amount` tokens from `fromUser` to `toAddress`, plus `fee` to the
 * treasury.  Returns the tx hashes.  Throws on insufficient balance.
 */
async function transfer(fromUser, toAddress, amount, fee = 0) {
  await _connect();
  if (!ethers.isAddress(toAddress)) {
    const e = new Error("recipient must be a valid EVM address");
    e.code = "InvalidAddress";
    throw e;
  }
  const signerAddress = new ethers.Wallet(decryptKey(fromUser.walletKeyEnc)).address;
  return _enqueue(signerAddress, async () => {
    const signer = new ethers.Wallet(decryptKey(fromUser.walletKeyEnc), provider);
    const signerToken = new ethers.Contract(TOKEN_ADDRESS, ERC20_ABI, signer);
    const value = ethers.parseUnits(String(amount), decimals);
    const feeValue = ethers.parseUnits(String(fee), decimals);
    const treasuryAddr = treasury();

    // Explicit nonce management — ethers auto-nonce races on automine nodes.
    let nonce = await provider.getTransactionCount(signerAddress, "pending");
    const send = async (fn) => {
      for (let i = 0; i < 3; i++) {
        try { return await fn(nonce); }
        catch (e) {
          if (e.code === "NONCE_EXPIRED" || /nonce/i.test(String(e.message))) {
            nonce = await provider.getTransactionCount(signerAddress, "pending");
            continue;
          }
          throw e;
        }
      }
      throw new Error("nonce retries exhausted");
    };

    const tx1 = await send((n) => signerToken.transfer(toAddress, value, { nonce: n }));
    nonce += 1;
    const r1 = await tx1.wait();

    let tx2 = null;
    if (feeValue > 0n) {
      tx2 = await send((n) => signerToken.transfer(treasuryAddr, feeValue, { nonce: n }));
      await tx2.wait();
    }
    return { paymentTx: r1.hash, feeTx: tx2 ? tx2.hash : null, treasury: treasuryAddr };
  });
}

/**
 * Execute a state-changing contract call signed by a user's wallet.
 * Serialized per user (nonce safety), returns the mined tx hash.
 */
async function contractCall(user, contractAddress, abi, method, args = [], opts = {}) {
  await _connect();
  const signerAddr = new ethers.Wallet(decryptKey(user.walletKeyEnc)).address;
  return _enqueue(signerAddr, async () => {
    const signer = new ethers.Wallet(decryptKey(user.walletKeyEnc), provider);
    const c = new ethers.Contract(contractAddress, abi, signer);
    // Explicit nonce management — ethers auto-nonce races on automine nodes.
    let nonce = await provider.getTransactionCount(signerAddr, "pending");
    for (let i = 0; i < 3; i++) {
      try {
        const tx = await c[method](...args, { ...opts, nonce });
        nonce += 1;
        return (await tx.wait()).hash;
      } catch (e) {
        const msg = String(e?.message || "");
        if (e.code === "NONCE_EXPIRED" || /nonce/i.test(msg)) {
          nonce = await provider.getTransactionCount(signerAddr, "pending");
          continue;
        }
        throw e;
      }
    }
    throw new Error("nonce retries exhausted");
  });
}

/** Read-only contract call (no gas, no signature needed for view fns —
 *  but we still use the user's signer for msg.sender-dependent views). */
async function contractView(user, contractAddress, abi, method, args = []) {
  await _connect();
  const signer = new ethers.Wallet(decryptKey(user.walletKeyEnc), provider);
  const c = new ethers.Contract(contractAddress, abi, signer);
  return c[method](...args);
}

/** Unauthenticated read-only call — for pure view functions. */
async function viewCall(contractAddress, abi, method, args = []) {
  await _connect();
  const c = new ethers.Contract(contractAddress, abi, provider);
  return c[method](...args);
}

/** Fetch an on-chain transaction receipt for verification pages. */
async function getReceipt(txHash) {
  await _connect();
  const [tx, receipt, block] = await Promise.all([
    provider.getTransaction(txHash),
    provider.getTransactionReceipt(txHash),
    null,
  ]);
  let blockNum = null, blockTs = null;
  if (receipt) {
    const b = await provider.getBlock(receipt.blockNumber);
    blockNum = receipt.blockNumber;
    blockTs = b ? Number(b.timestamp) : null;
  }
  const latest = await provider.getBlockNumber();
  return {
    tx, receipt, blockNumber: blockNum, blockTimestamp: blockTs,
    confirmations: receipt ? latest - blockNum + 1 : 0,
  };
}

module.exports = { createWallet, ensureWallet, balanceOf, ethBalanceOf, ensureGas, tokenInfo, transfer, contractCall, contractView, viewCall, getReceipt, encryptKey, decryptKey };
