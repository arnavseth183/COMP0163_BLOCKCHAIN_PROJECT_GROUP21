// ====== TransactChain Gateway — Express orchestration layer ======
// Sits in front of two ledgers:
//   * DAML ledger  -> business contracts (PaymentRequest, PaymentEscrow,
//                     DisputeCase, KYC, FeeSchedule)  [daml/PaymentGateway/]
//   * EVM ledger   -> on-chain settlement (PaymentGateway.sol escrow,
//                     fees, arbitration)               [contracts/]
// See README.md for architecture, threat model and run instructions.

// Load .env (Node >=20.6 built-in; no dependency needed)
try { process.loadEnvFile(); } catch { /* .env optional */ }

const express = require("express");
const path = require("path");
const crypto = require("crypto");
const session = require("express-session");
const bcrypt = require("bcryptjs");
const { ethers } = require("ethers");
const { getDB, couchUp } = require("./db");
const { PaymentGatewayService, countryCode } = require("./gateway/PaymentGatewayService");
const wallets = require("./wallets");
const contracts = require("./contracts");
const ti = require("./trustinvoice");

// ====== Initialize Express App ======
const app = express();
const PORT = process.env.PORT || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || "dev-only-secret-change-me";

// ====== Cross-border transfer fee schedule ======
// Sender country -> fee rate (fraction of transfer amount). ~100 countries
// across 9 tiers; unlisted countries fall back to DEFAULT.
const TRANSFER_FEE_RATES = {
  // --- Tier 1: lowest-cost corridors (major fintech corridors) ---
  INDIA: 0.010, PAKISTAN: 0.012, BANGLADESH: 0.012, SRI_LANKA: 0.013,
  NEPAL: 0.014, BHUTAN: 0.015, MALDIVES: 0.015,
  // --- Tier 2: South / Southeast Asia ---
  PHILIPPINES: 0.016, VIETNAM: 0.016, INDONESIA: 0.017, MALAYSIA: 0.017,
  THAILAND: 0.017, SINGAPORE: 0.015, MYANMAR: 0.020, CAMBODIA: 0.019,
  LAOS: 0.020, BRUNEI: 0.018,
  // --- Tier 3: East Asia ---
  CHINA: 0.018, JAPAN: 0.018, SOUTH_KOREA: 0.016, HONG_KONG: 0.014,
  TAIWAN: 0.016, MACAO: 0.018, MONGOLIA: 0.022,
  // --- Tier 4: Middle East ---
  UAE: 0.014, SAUDI_ARABIA: 0.015, QATAR: 0.015, KUWAIT: 0.016,
  BAHRAIN: 0.016, OMAN: 0.017, ISRAEL: 0.015, JORDAN: 0.018,
  LEBANON: 0.022, IRAQ: 0.024, IRAN: 0.028, YEMEN: 0.030,
  // --- Tier 5: Europe (EEA + UK + CH) ---
  UK: 0.015, GERMANY: 0.015, FRANCE: 0.015, NETHERLANDS: 0.015,
  BELGIUM: 0.016, LUXEMBOURG: 0.016, IRELAND: 0.015, AUSTRIA: 0.016,
  SWITZERLAND: 0.014, NORWAY: 0.014, SWEDEN: 0.015, DENMARK: 0.015,
  FINLAND: 0.016, ICELAND: 0.015, SPAIN: 0.016, PORTUGAL: 0.017,
  ITALY: 0.017, GREECE: 0.019, POLAND: 0.016, CZECH_REPUBLIC: 0.017,
  HUNGARY: 0.018, ROMANIA: 0.018, BULGARIA: 0.019, CROATIA: 0.018,
  SERBIA: 0.020, UKRAINE: 0.022, RUSSIA: 0.026, ESTONIA: 0.017,
  LATVIA: 0.017, LITHUANIA: 0.017, SLOVAKIA: 0.017, SLOVENIA: 0.017,
  MALTA: 0.018, CYPRUS: 0.019,
  // --- Tier 6: North America ---
  USA: 0.020, CANADA: 0.018, MEXICO: 0.020,
  // --- Tier 7: Latin America & Caribbean ---
  BRAZIL: 0.022, ARGENTINA: 0.024, CHILE: 0.020, COLOMBIA: 0.022,
  PERU: 0.023, ECUADOR: 0.024, VENEZUELA: 0.030, URUGUAY: 0.021,
  PARAGUAY: 0.024, BOLIVIA: 0.026, GUYANA: 0.025, SURINAME: 0.025,
  CUBA: 0.028, DOMINICAN_REPUBLIC: 0.024, PANAMA: 0.021,
  COSTA_RICA: 0.021, GUATEMALA: 0.024, HONDURAS: 0.025,
  EL_SALVADOR: 0.024, NICARAGUA: 0.025, JAMAICA: 0.026,
  TRINIDAD_AND_TOBAGO: 0.024, HAITI: 0.030, PUERTO_RICO: 0.022,
  // --- Tier 8: Africa ---
  NIGERIA: 0.024, GHANA: 0.022, KENYA: 0.020, SOUTH_AFRICA: 0.018,
  EGYPT: 0.020, MOROCCO: 0.019, ETHIOPIA: 0.026, TANZANIA: 0.022,
  UGANDA: 0.023, RWANDA: 0.022, ZAMBIA: 0.024, ZIMBABWE: 0.026,
  BOTSWANA: 0.020, NAMIBIA: 0.021, ANGOLA: 0.026, MOZAMBIQUE: 0.025,
  MADAGASCAR: 0.028, IVORY_COAST: 0.024, SENEGAL: 0.023,
  CAMEROON: 0.025, DEMOCRATIC_REPUBLIC_OF_THE_CONGO: 0.028,
  ALGERIA: 0.022, TUNISIA: 0.021, LIBYA: 0.028, SUDAN: 0.030,
  SOMALIA: 0.032, ERITREA: 0.030,
  // --- Tier 9: Oceania ---
  AUSTRALIA: 0.016, NEW_ZEALAND: 0.016, FIJI: 0.024,
  PAPUA_NEW_GUINEA: 0.026, SAMOA: 0.028, TONGA: 0.030,
  // Aliases for common display names used by the country dropdown
  UNITED_STATES: 0.020, UNITED_KINGDOM: 0.015, UNITED_ARAB_EMIRATES: 0.014,
  GREAT_BRITAIN: 0.015, HOLLAND: 0.015, VIET_NAM: 0.016,
  DEFAULT: 0.025,
};

const normalizeCountry = (c) =>
  (c || "").toUpperCase().trim().replace(/[\s\-]+/g, "_").replace(/[^A-Z_]/g, "");

const transferFeeRate = (country) =>
  TRANSFER_FEE_RATES[normalizeCountry(country)] ?? TRANSFER_FEE_RATES.DEFAULT;

// ====== Database Setup ======
// Uses CouchDB when reachable; falls back to an in-memory store otherwise
// so the app still works for local demos (see db.js).
let usersDB, transactionsDB, paymentsDB, balancesDB, gatewayService, dbMode = "unknown";

const dbReady = (async () => {
  const up = await couchUp();
  dbMode = up ? "CouchDB" : "in-memory";
  if (up) {
    const nano = require("nano")("http://admin:admin@127.0.0.1:5984");
    const dbList = await nano.db.list();
    for (const name of ["users", "transactions", "payments"]) {
      if (!dbList.includes(name)) {
        await nano.db.create(name);
        console.log(`✅ Created database: ${name}`);
      }
    }
  } else {
    console.log("ℹ️  CouchDB not reachable — using file-backed store (data/*.json persists across restarts)");
  }
  usersDB = await getDB("users");
  transactionsDB = await getDB("transactions");
  paymentsDB = await getDB("payments");
  balancesDB = await getDB("balances");
  gatewayService = new PaymentGatewayService({ store: paymentsDB });
})();

// ====== Middleware ======
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", maxAge: 1000 * 60 * 60 * 8 },
}));

// Admin accounts are read-only observers: they can view every page and
// ledger status, but cannot submit any transaction (payments, transfers,
// TRUST-INVOICE actions, governance, etc.).
app.use((req, res, next) => {
  // Auth endpoints stay open for everyone — logging in or creating a
  // customer/bank account is not a blockchain transaction.
  if (req.path === "/login" || req.path === "/register") return next();
  if (req.method !== "GET" && req.session?.user?.role === "admin") {
    if (req.path.startsWith("/api/")) {
      return res.status(403).json({ ok: false, error: "admin accounts cannot make transactions" });
    }
    return res.status(403).send("Admin accounts are read-only and cannot make transactions.");
  }
  next();
});

app.use(express.static(path.join(__dirname, "public")));
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

// ====== Auth helpers ======
function currentUser(req) {
  return req.session?.userEmail ? usersDB.get(req.session.userEmail).catch(() => null) : Promise.resolve(null);
}
function requireAuth(req, res, next) {
  if (!req.session?.userEmail) return res.redirect("/login");
  next();
}

// ====== Routes ======

// Home Page
app.get("/", (req, res) => {
  res.render("index", { user: req.session?.user });
});

// Register Page
app.get("/register", (req, res) => {
  res.render("register", { error: null, form: {} });
});

// Register Handler (passwords are bcrypt-hashed — never stored in plaintext)
app.post("/register", async (req, res) => {
  const { name, email, password, role, country } = req.body;
  const form = { name, email, role, country };
  // Self-registration is limited to customer/bank — the admin role can only
  // be provisioned once via ADMIN_EMAIL/ADMIN_PASSWORD env vars (see startup).
  const safeRole = ["customer", "bank"].includes(role) ? role : "customer";

  if (!email || !password || password.length < 8) {
    return res.status(400).render("register", {
      error: "Please provide your email and a password of at least 8 characters.",
      form,
    });
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const newUser = { name, email, passwordHash, role: safeRole, country, balance: 0 };

  try {
    // Provision a real EVM wallet: address + encrypted key + starter mUSDC.
    // If the chain is unreachable the account still registers; the wallet is
    // lazily created on first dashboard/transfer use.
    try {
      await wallets.ensureWallet(newUser);
    } catch (e) {
      console.warn("⚠️ wallet provisioning deferred:", e.message);
    }
    await usersDB.insert(newUser, email);
    req.session.userEmail = email;
    req.session.user = { name, email, role };
    res.redirect("/dashboard");
  } catch (err) {
    console.error("⚠️ Registration error:", err.message);
    const duplicate = err.status === 409 || err.error === "conflict";
    res.status(duplicate ? 409 : 500).render("register", {
      error: duplicate
        ? "That email is already registered. Try logging in instead."
        : "Something went wrong while creating your account. Please try again.",
      form,
    });
  }
});

// Login Page
app.get("/login", (req, res) => {
  res.render("login", { error: null });
});

// Login Handler
app.post("/login", async (req, res) => {
  const { email, password } = req.body;
  try {
    const user = await usersDB.get(email);
    // Support legacy plaintext docs during migration
    const ok = user.passwordHash
      ? await bcrypt.compare(password, user.passwordHash)
      : user.password === password;
    if (ok) {
      req.session.userEmail = email;
      req.session.user = { name: user.name, email: user.email, role: user.role };
      return res.redirect("/dashboard");
    }
    res.status(401).render("login", { error: "Incorrect email or password. Please try again." });
  } catch {
    res.status(401).render("login", { error: "No account found with that email. Please register first." });
  }
});

app.get("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/"));
});

// Dashboard — balance is read live from the chain (mUSDC balanceOf)
app.get("/dashboard", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    if (!user) return res.redirect("/login");
    let onchain = null;
    try {
      // Admin is read-only: never provision a wallet (that sends on-chain txs).
      if (user.role !== "admin") {
        await wallets.ensureWallet(user);        // mutates user in place
        await usersDB.insert(user);              // persist walletAddress/walletKeyEnc
      }
      if (user.walletAddress) onchain = await wallets.balanceOf(user.walletAddress);
    } catch (e) {
      console.warn("⚠️ on-chain balance unavailable:", e.message);
    }
    let vaults = [];
    if (contracts.isConfigured()) {
      try { vaults = await contracts.vaultsOf(user); } catch { /* chain down */ }
    }
    let tiBal = null;
    if (ti.isConfigured()) {
      try { tiBal = await ti.tiBalance(user); } catch { /* chain down */ }
    }
    const allTx = await transactionsDB.list({ include_docs: true });
    const recentTxs = allTx.rows
      .map((r) => r.doc)
      .filter((t) => t.sender === user.email || t.receiver === user.email || t.senderWallet === user.walletAddress)
      .sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")))
      .slice(0, 20);
    res.render("dashboard", {
      user, onchain, message: null,
      vaults,
      recentTxs,
      tiBal,
      tiOn: ti.isConfigured(),
      contracts: contracts.ADDR,
      contractsOn: contracts.isConfigured(),
    });
  } catch {
    res.redirect("/login");
  }
});

// ====== Extended protocol contracts (each action = a real on-chain tx) ======

// Auto-generated protocol report (COMP0163 structure, live chain evidence)
app.get("/report", async (req, res) => {
  try {
    const data = await require("./report").gather();
    data.sections = require("./report").sections(data);
    res.render("report", { data });
  } catch (e) {
    res.status(500).send("Report generation failed: " + e.message);
  }
});

// Master-level coursework report generator (live project evidence + user subtopics)
app.get("/coursework", async (req, res) => {
  const form = {
    title: "TransactChain & TRUST-INVOICE: Dual-Ledger Payment Gateway and Tokenised Invoice Financing Protocol",
    groupMembers: "COMP0163 Group Coursework (2026)",
    mode: "submission",
    includeAppendix: false,
    customSubtopics: "",
  };
  try {
    const model = await require("./coursework").generateReportModel(form);
    res.render("coursework", { model, form });
  } catch (e) {
    res.status(500).send("Coursework page failed: " + e.message);
  }
});

app.post("/coursework/preview", async (req, res) => {
  try {
    const opts = {
      title: req.body.title,
      groupMembers: req.body.groupMembers,
      mode: req.body.mode,
      includeAppendix: req.body.includeAppendix === "true",
      customSubtopics: req.body.customSubtopics,
    };
    const model = await require("./coursework").generateReportModel(opts);
    res.type("html").send(model.html);
  } catch (e) {
    res.status(500).send("Coursework preview failed: " + e.message);
  }
});

app.get("/coursework/preview", async (req, res) => {
  try {
    const model = await require("./coursework").generateReportModel({
      title: req.query.title,
      groupMembers: req.query.groupMembers,
      mode: req.query.mode,
      includeAppendix: req.query.includeAppendix === "true",
      customSubtopics: req.query.customSubtopics,
    });
    res.type("html").send(model.html);
  } catch (e) {
    res.status(500).send("Coursework preview failed: " + e.message);
  }
});

app.post("/coursework/pdf", async (req, res) => {
  try {
    const opts = {
      title: req.body.title,
      groupMembers: req.body.groupMembers,
      mode: req.body.mode,
      includeAppendix: req.body.includeAppendix === "true",
      customSubtopics: req.body.customSubtopics,
    };
    const generated = await require("./coursework").generatePdfBuffer(opts);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="track-1-masters-report.pdf"',
    });
    res.send(generated.pdf);
  } catch (e) {
    res.status(503).send("PDF export failed: " + e.message);
  }
});

// Separate diagram/design-evidence area
app.get("/diagrams", (req, res) => {
  const theme = req.query.theme === "dark" ? "dark" : "light";
  const items = require("./diagrams").renderAllDiagrams(theme);
  res.render("diagrams", { items, theme });
});

app.get("/diagrams/:id.svg", (req, res) => {
  const theme = req.query.theme === "dark" ? "dark" : "light";
  const item = require("./diagrams").renderDiagram(req.params.id, theme);
  res.type("image/svg+xml").send(item.svg);
});

app.get("/diagrams/:id/download", (req, res) => {
  const theme = req.query.theme === "dark" ? "dark" : "light";
  const item = require("./diagrams").renderDiagram(req.params.id, theme);
  res.set({
    "Content-Type": "image/svg+xml",
    "Content-Disposition": `attachment; filename="${item.id}.svg"`,
  });
  res.send(item.svg);
});

// TRUST-INVOICE protocol console
app.get("/protocol", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    if (!user) return res.redirect("/login");
    if (user.role !== "admin") {               // admin is read-only — no wallet provisioning txs
      await wallets.ensureWallet(user);
      await usersDB.insert(user);
    }
    let tiBal = null;
    if (ti.isConfigured()) {
      try { tiBal = await ti.tiBalance(user); } catch { /* chain down */ }
    }
    res.render("protocol", {
      user,
      tiBal,
      tiOn: ti.isConfigured(),
      contracts: ti.A,
      wallet: user.walletAddress,
    });
  } catch { res.redirect("/login"); }
});

// Local block explorer — etherscan-style view of the dev chain.
app.get("/explorer", async (req, res) => {
  try {
    const { ethers } = require("ethers");
    const provider = new ethers.JsonRpcProvider(process.env.EVM_RPC_URL || "http://127.0.0.1:8545");
    const latest = await provider.getBlockNumber();
    const blocks = [];
    for (let n = latest; n > Math.max(0, latest - 15) && blocks.length < 15; n--) {
      const b = await provider.getBlock(n, true);
      if (!b) continue;
      blocks.push({
        number: n,
        timestamp: Number(b.timestamp),
        txCount: b.transactions.length,
        gasUsed: b.gasUsed.toString(),
        txs: b.transactions.slice(0, 10).map((t) => ({ hash: typeof t === "string" ? t : t.hash, to: typeof t === "string" ? null : t.to })),
      });
    }
    res.render("explorer", { blocks, latest, error: null });
  } catch (e) {
    res.render("explorer", { blocks: [], latest: 0, error: e.message });
  }
});

// ---- Governance token ----
app.post("/api/governance/delegate", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    await wallets.ensureWallet(user);
    const delegatee = req.body.delegatee || user.walletAddress;
    const txHash = await contracts.govDelegate(user, delegatee);
    res.send(`✅ Delegated voting power on-chain. Tx: <a href="/verify/${txHash}"><code>${txHash}</code></a>`);
  } catch (e) { res.send(`❌ ${e.shortMessage || e.message}`); }
});

// ---- TimelockVault ----
app.post("/api/vault/deposit", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    await wallets.ensureWallet(user);
    const amount = parseFloat(req.body.amount);
    if (!(amount > 0)) return res.send("❌ Invalid amount");
    const lockDays = parseFloat(req.body.lockDays) || 0;
    const txHash = await contracts.vaultDeposit(user, amount, lockDays);
    res.send(`✅ Vault deposit of ${amount} mUSDC locked on-chain. Tx: <a href="/verify/${txHash}"><code>${txHash}</code></a> <a href="/dashboard">Back</a>`);
  } catch (e) { res.send(`❌ ${e.shortMessage || e.message} <a href="/dashboard">Back</a>`); }
});

app.post("/api/vault/withdraw", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    const vaultId = parseInt(req.body.vaultId, 10);
    const txHash = await contracts.vaultWithdraw(user, vaultId);
    res.send(`✅ Vault #${vaultId} withdrawal settled on-chain. Tx: <a href="/verify/${txHash}"><code>${txHash}</code></a> <a href="/dashboard">Back</a>`);
  } catch (e) { res.send(`❌ ${e.shortMessage || e.message} <a href="/dashboard">Back</a>`); }
});

// ---- PaymentSplitter ----
app.post("/api/splitter/deposit", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    await wallets.ensureWallet(user);
    const amount = parseFloat(req.body.amount);
    if (!(amount > 0)) return res.send("❌ Invalid amount");
    const txHash = await contracts.splitterDeposit(user, amount);
    res.send(`✅ Split deposit of ${amount} mUSDC distributed on-chain. Tx: <a href="/verify/${txHash}"><code>${txHash}</code></a> <a href="/dashboard">Back</a>`);
  } catch (e) { res.send(`❌ ${e.shortMessage || e.message} <a href="/dashboard">Back</a>`); }
});

app.post("/api/splitter/release", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    const payee = req.body.payee || user.walletAddress;
    const txHash = await contracts.splitterRelease(user, payee);
    res.send(`✅ Split release claimed on-chain. Tx: <a href="/verify/${txHash}"><code>${txHash}</code></a> <a href="/dashboard">Back</a>`);
  } catch (e) { res.send(`❌ ${e.shortMessage || e.message} <a href="/dashboard">Back</a>`); }
});

// ---- MilestoneEscrow ----
app.post("/api/milestone/fund", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    await wallets.ensureWallet(user);
    const payee = req.body.payeeAddress;
    const amount = parseFloat(req.body.amount);
    const days = parseInt(req.body.days || "30", 10);
    const parts = String(req.body.milestones || "100").split(",").map((s) => parseFloat(s.trim())).filter((n) => n > 0);
    if (!ethers.isAddress(payee) || !(amount > 0) || parts.length === 0) {
      return res.send("❌ Need a valid payee address, amount, and comma-separated milestone amounts that sum to the total.");
    }
    if (Math.abs(parts.reduce((a, b) => a + b, 0) - amount) > 0.000001) {
      return res.send("❌ Milestone amounts must sum exactly to the total amount.");
    }
    const milestones = parts.map((a, i) => ({ id: `m${i + 1}`, amount: a }));
    const escrowId = `escrow-${Date.now()}-${user.email}`;
    const txHash = await contracts.milestoneFund(user, { escrowId, payee, amount, days, milestones });
    res.send(`✅ Milestone escrow funded on-chain (${parts.length} milestones). Tx: <a href="/verify/${txHash}"><code>${txHash}</code></a> ID: <code>${escrowId}</code> <a href="/dashboard">Back</a>`);
  } catch (e) { res.send(`❌ ${e.shortMessage || e.message} <a href="/dashboard">Back</a>`); }
});

app.post("/api/milestone/:action", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    const { escrowId, milestoneId } = req.body;
    const action = req.params.action; // approveMilestone | claimMilestone
    if (!["approveMilestone", "claimMilestone"].includes(action) || !escrowId) {
      return res.status(400).send("bad request");
    }
    const txHash = await contracts.milestoneAction(user, action, escrowId, milestoneId || "m1");
    res.send(`✅ ${action} executed on-chain. Tx: <a href="/verify/${txHash}"><code>${txHash}</code></a> <a href="/dashboard">Back</a>`);
  } catch (e) { res.send(`❌ ${e.shortMessage || e.message} <a href="/dashboard">Back</a>`); }
});

// ---- RecurringPayment ----
app.post("/api/recurring/create", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    await wallets.ensureWallet(user);
    const payee = req.body.payeeAddress;
    const amount = parseFloat(req.body.amount);
    const intervalHours = parseInt(req.body.intervalHours || "24", 10);
    const maxPeriods = parseInt(req.body.maxPeriods || "0", 10);
    const startInHours = Math.max(1, parseInt(req.body.startInHours || "1", 10));
    const maxTotal = parseFloat(req.body.maxTotal) || 0;
    if (!ethers.isAddress(payee) || !(amount > 0) || intervalHours < 1) {
      return res.send("❌ Need a valid payee address, amount and interval ≥1h.");
    }
    const mandateId = `mandate-${Date.now()}-${user.email}`;
    const txHash = await contracts.recurringCreate(user, {
      mandateId, payee, amount, intervalHours, maxPeriods, startInHours, maxTotal,
    });
    res.send(`✅ Recurring mandate created on-chain. Tx: <a href="/verify/${txHash}"><code>${txHash}</code></a> ID: <code>${mandateId}</code> <a href="/dashboard">Back</a>`);
  } catch (e) { res.send(`❌ ${e.shortMessage || e.message} <a href="/dashboard">Back</a>`); }
});

app.post("/api/recurring/:action", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    const { mandateId } = req.body;
    const action = req.params.action; // charge | cancel
    if (!["charge", "cancel"].includes(action) || !mandateId) return res.status(400).send("bad request");
    const fn = action === "charge" ? contracts.recurringCharge : contracts.recurringCancel;
    const txHash = await fn(user, mandateId);
    res.send(`✅ ${action} executed on-chain. Tx: <a href="/verify/${txHash}"><code>${txHash}</code></a> <a href="/dashboard">Back</a>`);
  } catch (e) { res.send(`❌ ${e.shortMessage || e.message} <a href="/dashboard">Back</a>`); }
});

// On-chain transfer: real mUSDC ERC-20 transfers signed by each user's
// wallet key.  Sender pays amount -> receiver, fee -> treasury.
app.post("/transfer", requireAuth, async (req, res) => {
  const { senderEmail, receiverEmail, senderCountry, receiverCountry, amount } = req.body;
  const amt = parseFloat(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    return res.send("❌ Enter a valid positive amount. <a href='/dashboard'>Back</a>");
  }

  try {
    const sender = await usersDB.get(senderEmail).catch(() => null);
    const receiver = await usersDB.get(receiverEmail).catch(() => null);

    if (!sender) return res.send("❌ Sender account not found. <a href='/dashboard'>Back</a>");
    if (!receiver) return res.send(`❌ No account found for receiver "${receiverEmail}". They must register first. <a href='/dashboard'>Back</a>`);
    if (senderEmail === receiverEmail) return res.send("❌ Cannot transfer to yourself. <a href='/dashboard'>Back</a>");

    // Ensure both parties have wallets (receiver only needs an address).
    await wallets.ensureWallet(sender);
    await wallets.ensureWallet(receiver);
    await usersDB.insert(sender);
    await usersDB.insert(receiver);

    const feeRate = transferFeeRate(senderCountry);
    const fee = amt * feeRate;

    // Check the real on-chain balance before submitting.
    const bal = await wallets.balanceOf(sender.walletAddress);
    const required = amt + fee;
    if (!(parseFloat(bal.formatted) >= required)) {
      return res.send(`❌ Insufficient on-chain balance. You have ${bal.formatted} mUSDC, need ${required.toFixed(6)}. <a href='/dashboard'>Back</a>`);
    }

    // Settle on-chain: amount -> receiver wallet, fee -> treasury.
    const { paymentTx, feeTx, treasury } = await wallets.transfer(
      sender, receiver.walletAddress, amt.toFixed(6), fee.toFixed(6)
    );

    const ref = "TX-" + Date.now().toString(36).toUpperCase() + "-" +
      crypto.randomBytes(3).toString("hex").toUpperCase();

    // Every transfer also registers a TRUST-INVOICE invoice on-chain so the
    // reference number resolves to a live invoice in /protocol. Failure here
    // must not fail the payment itself.
    let tiFp = null, tiTxHash = null, tiError = null;
    if (ti.isConfigured()) {
      try {
        const maturityTs = Math.floor(Date.now() / 1000) + 30 * 86400;
        tiTxHash = await ti.registerInvoice(sender, {
          ref,
          debtor: receiver.walletAddress,
          faceValue: amt,
          financingTarget: amt * 0.95,
          maturityTs,
        });
        tiFp = await wallets.viewCall(ti.A.registry, [
          "function computeFingerprint(address,address,string) view returns (bytes32)",
        ], "computeFingerprint", [sender.walletAddress, receiver.walletAddress, ref]);
        await recordTiTx(sender, {
          action: "register", fp: tiFp, ref, amount: amt,
          txHash: tiTxHash, note: "auto: transfer " + ref,
        });
      } catch (e) {
        tiError = e.shortMessage || e.message;
        console.warn("⚠️ auto TRUST-INVOICE registration failed:", tiError);
      }
    }

    // Mirror the payment on the dual-ledger gateway (DAML agreement + EVM
    // escrow) under the same reference so it appears in the gateway payments
    // table. Failure must not fail the transfer itself.
    let gwPaymentId = null, gwError = null;
    try {
      const gw = await gatewayService.createPayment({
        buyer: sender.email,
        merchant: receiver.walletAddress,
        amount: amt,
        currency: "USD",
        senderCountry,
        invoiceRef: ref,
      });
      gwPaymentId = gw.id;
    } catch (e) {
      gwError = e.shortMessage || e.message;
      console.warn("⚠️ auto gateway payment failed:", gwError);
    }

    const transaction = {
      ref,
      tiFingerprint: tiFp,
      tiTxHash,
      tiError,
      gatewayPaymentId: gwPaymentId,
      gatewayError: gwError,
      sender: sender.email,
      receiver: receiver.email,
      senderWallet: sender.walletAddress,
      receiverWallet: receiver.walletAddress,
      senderCountry,
      receiverCountry,
      amount: amt,
      fee,
      feeRate,
      paymentTxHash: paymentTx,
      feeTxHash: feeTx,
      treasury,
      ledger: "evm",
      timestamp: new Date().toISOString(),
    };
    await transactionsDB.insert(transaction);

    // Persist post-transfer balances so a fresh chain redeploy can restore them.
    refreshRecordedBalances(sender.walletAddress);
    refreshRecordedBalances(receiver.walletAddress);

    res.send(
      `<div style="border:1px solid #34d399;background:#14532d22;padding:16px 18px;border-radius:12px;margin-top:14px;max-width:680px;color:#e8ecf4">` +
      `<strong style="font-size:1.05em;color:#34d399">✅ Transfer settled on-chain</strong><br><br>` +
      `<strong>Amount:</strong> ${amt} mUSDC &nbsp;·&nbsp; <strong>Route:</strong> ${senderCountry} → ${receiverCountry}<br>` +
      `<strong>Reference:</strong> <code style="font-size:1em;color:#22d3ee">${ref}</code>` +
      ` <button type="button" class="ti-btn small ghost" data-ref="${ref}" onclick="copyRef(this)">Copy</button><br>` +
      `<strong>Fee:</strong> ${fee.toFixed(6)} mUSDC (${(feeRate * 100).toFixed(2)}%)<br><br>` +
      (tiFp
        ? `TRUST-INVOICE invoice registered — fingerprint <code style="color:#22d3ee">${tiFp.slice(0, 18)}…</code>. ` +
          `Enter <code>${ref}</code> in the <a href='/protocol'>TRUST-INVOICE console</a> to view it.<br>`
        : (tiError ? `<span style="color:#f87171">TRUST-INVOICE auto-registration failed: ${tiError}</span><br>` : "")) +
      (gwPaymentId
        ? `Dual-ledger payment mirrored: <code style="color:#22d3ee">${gwPaymentId.slice(0, 8)}…</code> (admin → Gateway Payments)<br>`
        : (gwError ? `<span style="color:#f87171">Dual-ledger mirror failed: ${gwError}</span><br>` : "")) +
      `<strong>Transactions:</strong> ` +
      `<a href="/verify/${paymentTx}">payment tx ✓</a>` +
      (feeTx ? ` · <a href="/verify/${feeTx}">fee tx ✓</a>` : "") +
      `<br><br><a href="/dashboard">Refresh dashboard</a></div>`
    );
  } catch (err) {
    console.error("⚠️ Transaction error:", err);
    res.send(`❌ Transaction failed on-chain: ${err.shortMessage || err.message}. <a href='/dashboard'>Back</a>`);
  }
});

// Admin Dashboard
// Admin Dashboard — unified view of transfers, TRUST-INVOICE txs, invoices, and dual-ledger payments
app.get("/admin", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    if (user?.role !== "bank" && user?.role !== "admin") return res.status(403).send("Forbidden");
    const [allTx, allPay, invoices, allUsers] = await Promise.all([
      transactionsDB.list({ include_docs: true }),
      paymentsDB.list({ include_docs: true }),
      ti.listInvoices().catch(() => []),
      usersDB.list({ include_docs: true }).catch(() => ({ rows: [] })),
    ]);
    const txs = allTx.rows
      .map((r) => r.doc)
      .sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
    const payments = allPay.rows
      .map((r) => r.doc)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    // Accounts view: never expose password hashes or encrypted wallet keys.
    const accounts = allUsers.rows
      .map((r) => {
        const { passwordHash, password, walletKeyEnc, ...safe } = r.doc || {};
        return safe;
      })
      .sort((a, b) => String(a.email || "").localeCompare(String(b.email || "")));
    // Attach mined block numbers to every on-chain reference so admins can
    // see exactly where each transaction landed.
    {
      try {
        const provider = new ethers.JsonRpcProvider(process.env.EVM_RPC_URL || "http://127.0.0.1:8545");
        const hashes = new Set();
        const hashOf = {
          tx: (t) => t.txHash || t.paymentTxHash || null,
          pay: (p) => p.legs?.settlement?.ref || null,
        };
        for (const t of txs) { const h = hashOf.tx(t); if (h) hashes.add(h); }
        for (const p of payments) { const h = hashOf.pay(p); if (h) hashes.add(h); }
        const blocks = new Map();
        await Promise.all([...hashes].map(async (h) => {
          try {
            const r = await provider.getTransactionReceipt(h);
            if (r) blocks.set(h, r.blockNumber);
          } catch { /* dropped tx or chain hiccup */ }
        }));
        for (const t of txs) t.blockNumber = blocks.get(hashOf.tx(t)) ?? null;
        for (const p of payments) p.blockNumber = blocks.get(hashOf.pay(p)) ?? null;
      } catch { /* chain unreachable — block column stays empty */ }
    }
    // Real balances live on-chain — read them live (the stored `balance`
    // field is only a legacy placeholder).
    await Promise.all(accounts.map(async (u) => {
      u.onchainBalance = null;
      if (u.walletAddress) {
        try {
          const b = await wallets.balanceOf(u.walletAddress);
          u.onchainBalance = b.formatted;
        } catch { /* chain unreachable — show dash */ }
      }
    }));
    // Reference lookup — find a payment, invoice, or saved transaction by
    // whatever identifier the user has: payment UUID, invoiceRef, fingerprint,
    // TI ref, transfer reference, or tx hash.
    const q = String(req.query.q || "").trim();
    const lookup = q ? {
      query: q,
      payment: payments.find((p) =>
        p.id === q || String(p.id).startsWith(q) ||
        (p.invoiceRef && String(p.invoiceRef) === q)) || null,
      invoice: invoices.find((i) =>
        i.fp === q || String(i.fp || "").startsWith(q) ||
        (i.ref && String(i.ref) === q)) || null,
      tx: txs.find((t) =>
        (t.ref && (t.ref === q || String(t.ref).startsWith(q))) ||
        t.txHash === q || t.paymentTxHash === q ||
        (t.paymentTxHash && String(t.paymentTxHash).startsWith(q))) || null,
    } : null;
    res.render("admin", { txs, payments, invoices, accounts, lookup });
  } catch (err) {
    console.error("⚠️ Admin view error:", err);
    res.send("❌ Cannot load transactions.");
  }
});

// ====== Blockchain Gateway API (dual-ledger) ======

// ====== TRUST-INVOICE protocol API ======
// Every route returns { ok, txHash?, ... } — the UI renders tx links to /verify.

function tiGuard(req, res) {
  if (!ti.isConfigured()) { res.status(503).json({ ok: false, error: "TRUST-INVOICE contracts not deployed" }); return null; }
  return currentUser(req).then((u) => {
    if (!u) { res.status(401).json({ ok: false, error: "login required" }); return null; }
    return wallets.ensureWallet(u).then(() => u);
  });
}

async function recordTiTx(user, { action, fp = null, ref = null, amount = null, txHash = null, mode = "custodial", note = null }) {
  try {
    await transactionsDB.insert({
      type: "trust-invoice",
      action,
      fp,
      ref,
      amount: amount != null && Number.isFinite(Number(amount)) ? Number(amount) : null,
      sender: user.email,
      senderWallet: user.walletAddress,
      txHash,
      mode,
      note,
      ledger: "evm",
      timestamp: new Date().toISOString(),
    });
  } catch (e) {
    console.warn("⚠️ could not persist TRUST-INVOICE tx:", e.message);
  }
}

// ---- persisted balance records (data/balances.json) -----------------------
// The live chain is the source of truth while it survives; this record lets a
// fresh chain redeploy restore each wallet's last known balance — the same
// way transactions.json preserves the payment logs across resets.
async function getBalanceRecord(walletAddress) {
  try {
    return await balancesDB.get(String(walletAddress).toLowerCase());
  } catch {
    return null;
  }
}

async function saveBalanceRecord(walletAddress, fields) {
  try {
    const key = String(walletAddress).toLowerCase();
    const existing = await getBalanceRecord(key);
    const doc = {
      _id: key,
      musdc: fields.musdc ?? existing?.musdc,
      tiUsdc: fields.tiUsdc ?? existing?.tiUsdc,
      updatedAt: new Date().toISOString(),
    };
    if (existing?._rev) doc._rev = existing._rev;
    await balancesDB.insert(doc, key);
  } catch (e) {
    console.warn("⚠️ could not persist balance record:", e.message);
  }
}

/** Re-read a wallet's on-chain balances and refresh its persisted record. */
async function refreshRecordedBalances(walletAddress) {
  try {
    const bal = await wallets.balanceOf(walletAddress);
    const fields = { musdc: parseFloat(bal.formatted) || 0 };
    if (ti.isConfigured()) {
      try {
        const tb = await ti.tiBalance({ walletAddress });
        fields.tiUsdc = parseFloat(tb.formatted) || 0;
      } catch { /* keep existing tiUsdc */ }
    }
    await saveBalanceRecord(walletAddress, fields);
  } catch { /* best-effort */ }
}
app.get("/api/ti/status", async (req, res) => {
  res.json({ configured: ti.isConfigured(), contracts: ti.A, statuses: ti.STATUS, actions: ti.ACTIONS });
});
// ABIs + addresses for non-custodial (MetaMask) signing — public data.
app.get("/api/ti/abis", (req, res) => {
  res.json({ ok: true, contracts: ti.A, abis: ti.ABIS });
});
// keccak256 helper for client-side doc/evidence hash commitments
app.post("/api/ti/hash", (req, res) => {
  try { res.json({ ok: true, hash: ethers.id(String(req.body.input || "")) }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// Unsigned calldata for governance queue/execute (MetaMask path)
app.get("/api/ti/govtx/:id/:step", async (req, res) => {
  try {
    res.json({ ok: true, ...ti.govTxData(req.params.id, req.params.step) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// Unsigned calldata builder — the browser wallet signs & broadcasts.
app.post("/api/ti/txdata", async (req, res) => {
  try {
    const { contract, method, args } = req.body;
    if (!contract || !method) return res.status(400).json({ ok: false, error: "contract+method required" });
    const tx = ti.txData(contract, method, args || []);
    res.json({ ok: true, ...tx });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Generic authenticated action wrapper: POST /api/ti/<action>
const TI_ACTIONS = {
  confirm:   { fn: (u, b) => ti.confirmIssuer(u, b.fp),            body: ["fp"] },
  ack:       { fn: (u, b) => ti.ackDebtor(u, b.fp),               body: ["fp"] },
  verify:    { fn: (u, b) => ti.verifyInvoice(b.fp),              body: ["fp"] },
  start:     { fn: (u, b) => ti.startFundraising(b.fp),           body: ["fp"] },
  open:      { fn: (u, b) => ti.openFunding(b.fp),                body: ["fp"] },
  cancel:    { fn: (u, b) => ti.cancelInvoice(u, b.fp),           body: ["fp"] },
  contribute:{ fn: (u, b) => ti.contribute(u, b.fp, b.amount),    body: ["fp", "amount"] },
  expire:    { fn: (u, b) => ti.claimExpiryRefund(b.fp),         body: ["fp"] },
  repay:     { fn: (u, b) => ti.repay(u, b.fp, b.amount),         body: ["fp", "amount"] },
  claim:     { fn: (u, b) => ti.claim(u, b.fp),                   body: ["fp"] },
  default:   { fn: (u, b) => ti.declareDefault(b.fp),             body: ["fp"] },
  dispute:   { fn: (u, b) => ti.raiseDispute(u, b.fp, b.evidence),body: ["fp", "evidence"] },
  resolve:   { fn: (u, b) => ti.resolveDispute(b.resolution ?? 0, b.fp, b.recoveryAmount ?? 0), body: ["fp", "resolution", "recoveryAmount"] },
  vote:      { fn: async (u, b) => { const r = await ti.voteGov(u, b.proposalId, b.support !== false); return r?.hash || r; }, body: ["proposalId", "support"] },
  queue:     { fn: async (u, b) => { const r = await ti.queueGov(u, b.proposalId); return r?.hash || r; }, body: ["proposalId"] },
  execute:   { fn: async (u, b) => { const r = await ti.executeGov(b.proposalId); return r?.hash || r; }, body: ["proposalId"] },
};

for (const [name, spec] of Object.entries(TI_ACTIONS)) {
  app.post(`/api/ti/${name}`, async (req, res) => {
    try {
      const user = await tiGuard(req, res);
      if (!user) return;
      for (const k of spec.body) if (req.body[k] === undefined) return res.status(400).json({ ok: false, error: `missing ${k}` });
      const txHash = await spec.fn(user, req.body);
      await recordTiTx(user, {
        action: name,
        fp: req.body.fp || null,
        amount: req.body.amount ?? req.body.recoveryAmount ?? null,
        txHash,
        note: req.body.proposalId ? `proposal ${req.body.proposalId}` : null,
      });
      refreshRecordedBalances(user.walletAddress);
      res.json({ ok: true, txHash, verify: `/verify/${txHash}` });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.shortMessage || e.message });
    }
  });
}

app.post("/api/ti/register", async (req, res) => {
  try {
    const user = await tiGuard(req, res);
    if (!user) return;
    const { ref, debtor, faceValue, financingTarget, maturityDays } = req.body;
    if (!ref || !debtor || !faceValue || !financingTarget) {
      return res.status(400).json({ ok: false, error: "ref, debtor, faceValue, financingTarget required" });
    }
    const fv = parseFloat(faceValue), ft = parseFloat(financingTarget);
    const days = parseInt(maturityDays || "60", 10);
    if (!ethers.isAddress(debtor)) {
      return res.status(400).json({ ok: false, error: "debtor must be a valid 0x wallet address" });
    }
    if (debtor.toLowerCase() === user.walletAddress.toLowerCase()) {
      return res.status(400).json({ ok: false, error: "debtor cannot be your own wallet — the invoice must be owed BY someone else" });
    }
    if (!(fv > 0) || !(ft > 0)) {
      return res.status(400).json({ ok: false, error: "faceValue and financingTarget must be positive numbers" });
    }
    if (ft >= fv) {
      return res.status(400).json({ ok: false, error: "financingTarget must be LESS than faceValue (investors need a discount)" });
    }
    if (!(days > 0)) {
      return res.status(400).json({ ok: false, error: "maturity must be a positive number of days" });
    }
    // Duplicate check — same issuer + debtor + ref produces the same
    // fingerprint, which the contract rejects on-chain.
    const fpCheck = await wallets.viewCall(ti.A.registry, [
      "function computeFingerprint(address,address,string) view returns (bytes32)",
    ], "computeFingerprint", [user.walletAddress, debtor, ref]);
    const existing = await ti.listInvoices().catch(() => []);
    if (existing.some((i) => String(i.fp).toLowerCase() === String(fpCheck).toLowerCase())) {
      return res.status(400).json({ ok: false, error: `invoice "${ref}" is already registered for this debtor (fingerprint ${String(fpCheck).slice(0,14)}…)` });
    }
    const maturityTs = Math.floor(Date.now() / 1000) + days * 86400;
    const txHash = await ti.registerInvoice(user, {
      ref, debtor, faceValue: parseFloat(faceValue),
      financingTarget: parseFloat(financingTarget), maturityTs,
    });
    // compute fingerprint for the response
    const fp = await wallets.viewCall(ti.A.registry, [
      "function computeFingerprint(address,address,string) view returns (bytes32)",
    ], "computeFingerprint", [user.walletAddress, debtor, ref]);
    await recordTiTx(user, { action: "register", fp, ref, amount: parseFloat(faceValue), txHash });
    res.json({ ok: true, txHash, fingerprint: fp, verify: `/verify/${txHash}` });
  } catch (e) { res.status(500).json({ ok: false, error: e.shortMessage || e.message }); }
});

app.post("/api/ti/propose", async (req, res) => {
  try {
    const user = await tiGuard(req, res);
    if (!user) return;
    const { action, params } = req.body;
    const actionId = ti.ACTIONS.indexOf(action);
    if (actionId < 0) return res.status(400).json({ ok: false, error: "unknown action" });
    const paramsHex = params || "0x";
    const result = await ti.proposeGov(user, actionId, paramsHex);
    const proposalId = result.proposalId || result;
    const txHash = result.txHash || result;
    await recordTiTx(user, { action: "propose", txHash, note: `${action} (#${proposalId})` });
    res.json({ ok: true, txHash, proposalId: String(proposalId), verify: `/verify/${txHash}` });
  } catch (e) { res.status(500).json({ ok: false, error: e.shortMessage || e.message }); }
});

// Bank-role admin helpers: investor allowlist, verifier grant, TI-USDC faucet
app.post("/api/ti/allow", async (req, res) => {
  try {
    const user = await tiGuard(req, res);
    if (!user) return;
    if (user.role !== "bank" && user.role !== "admin") return res.status(403).json({ ok: false, error: "bank role required" });
    const result = await ti.allowInvestor(req.body.address, req.body.allowed !== false);
    await recordTiTx(user, { action: "allow", txHash: result.txHash, note: `${req.body.address} (${result.proposalId})` });
    res.json({ ok: true, txHash: result.txHash, proposalId: result.proposalId, note: "governance proposal submitted — vote/queue/execute to apply" });
  } catch (e) { res.status(500).json({ ok: false, error: e.shortMessage || e.message }); }
});

app.post("/api/ti/fund", async (req, res) => {
  try {
    const user = await tiGuard(req, res);
    if (!user) return;
    const amount = parseFloat(req.body.amount || "1000");
    const txHash = await ti.fundUserTiUsdc(user, amount);
    await recordTiTx(user, { action: "faucet-ti-usdc", amount, txHash });
    refreshRecordedBalances(user.walletAddress);
    res.json({ ok: true, txHash, verify: `/verify/${txHash}` });
  } catch (e) { res.status(500).json({ ok: false, error: e.shortMessage || e.message }); }
});

// Governance participation: GT faucet + self-delegation + verifier staking
app.post("/api/ti/fund-gt", async (req, res) => {
  try {
    const user = await tiGuard(req, res);
    if (!user) return;
    const amount = parseFloat(req.body.amount || "1000");
    const txHash = await ti.fundUserGt(user, amount);
    const delHash = await ti.selfDelegate(user);
    await recordTiTx(user, { action: "faucet-tig", amount, txHash });
    res.json({ ok: true, txHash, delegateTx: delHash, verify: `/verify/${txHash}` });
  } catch (e) { res.status(500).json({ ok: false, error: e.shortMessage || e.message }); }
});

app.post("/api/ti/stake", async (req, res) => {
  try {
    const user = await tiGuard(req, res);
    if (!user) return;
    const amount = parseFloat(req.body.amount || "500");
    const txHash = await ti.stakeVerifier(user, amount);
    await recordTiTx(user, { action: "stake", amount, txHash });
    refreshRecordedBalances(user.walletAddress);
    res.json({ ok: true, txHash, verify: `/verify/${txHash}` });
  } catch (e) { res.status(500).json({ ok: false, error: e.shortMessage || e.message }); }
});
app.post("/api/ti/unstake", async (req, res) => {
  try {
    const user = await tiGuard(req, res);
    if (!user) return;
    const amount = parseFloat(req.body.amount || "0");
    const txHash = await ti.unstakeVerifier(user, amount);
    await recordTiTx(user, { action: "unstake", amount, txHash });
    refreshRecordedBalances(user.walletAddress);
    res.json({ ok: true, txHash, verify: `/verify/${txHash}` });
  } catch (e) { res.status(500).json({ ok: false, error: e.shortMessage || e.message }); }
});

// Record non-custodial (MetaMask) transactions into unified transaction history
app.post("/api/ti/record", async (req, res) => {
  try {
    const user = await tiGuard(req, res);
    if (!user) return;
    const { action, fp, ref, amount, txHash, account } = req.body || {};
    if (!action || !txHash) return res.status(400).json({ ok: false, error: "action and txHash required" });
    await recordTiTx(
      { email: user.email, walletAddress: account || user.walletAddress },
      { action, fp: fp || null, ref: ref || null, amount: amount ?? null, txHash, mode: "metamask" }
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Unified list of on-chain registered invoices + saved TRUST-INVOICE transaction history
app.get("/api/ti/invoices", async (req, res) => {
  try {
    const user = await tiGuard(req, res);
    if (!user) return;
    const [invoices, allTx] = await Promise.all([
      ti.listInvoices(),
      transactionsDB.list({ include_docs: true }),
    ]);
    const history = allTx.rows
      .map((r) => r.doc)
      .filter((t) => t.type === "trust-invoice")
      .sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")))
      .slice(0, 50);
    res.json({ ok: true, invoices, history });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Governance proposal state viewer
app.get("/api/ti/govstate/:id", async (req, res) => {
  try {
    res.json({ ok: true, ...(await ti.proposalState(req.params.id)), params: await ti.proposalParams() });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Invoice state viewer — everything the UI needs for one fingerprint.
// Also accepts an invoice reference (e.g. the TX-... ref auto-generated on
// transfers) or a fingerprint prefix and resolves it to the fingerprint.
app.get("/api/ti/state/:fp", async (req, res) => {
  try {
    let fp = req.params.fp;
    if (!/^0x[0-9a-fA-F]{64}$/.test(fp)) {
      const match = (await ti.listInvoices()).find((i) =>
        i.ref === fp || String(i.fp || "").startsWith(fp));
      if (!match) {
        return res.status(404).json({ ok: false, error: "no invoice matches that reference" });
      }
      fp = match.fp;
    }
    const [invoice, funding, repaid] = await Promise.all([
      ti.invoiceView(fp), ti.fundingView(fp), ti.repaidView(fp),
    ]);
    const dispute = await ti.disputeView(fp).catch(() => null);
    res.json({ ok: true, invoice, funding, repaid, dispute });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Admin-only ledger status page
app.get("/status", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    if (user?.role !== "bank" && user?.role !== "admin") return res.status(403).send("Forbidden");
    const [status, allPay] = await Promise.all([
      gatewayService.status(),
      paymentsDB.list({ include_docs: true }).catch(() => ({ rows: [] })),
    ]);
    const payments = allPay.rows
      .map((r) => r.doc)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    const tests = require("./report").parseTestResults();
    res.render("status", { status, payments, tests });
  } catch (err) {
    console.error("⚠️ Status page error:", err);
    res.status(500).send("Cannot load ledger status.");
  }
});

// Ledger health / status (admin only)
app.get("/api/status", requireAuth, async (req, res) => {
  try {
    const user = await currentUser(req);
    if (user?.role !== "bank" && user?.role !== "admin") return res.status(403).json({ ok: false, error: "admin access required" });
    res.json(await gatewayService.status());
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Transfer fee lookup: ?country=India&amount=1000 -> { rate, fee, total }
app.get("/api/fees", (req, res) => {
  const country = req.query.country || "";
  const amount = Number(req.query.amount);
  const rate = transferFeeRate(country);
  const fee = Number.isFinite(amount) && amount > 0 ? amount * rate : null;
  res.json({
    country: country || null,
    normalized: normalizeCountry(country) || null,
    rate,
    ratePercent: `${(rate * 100).toFixed(2)}%`,
    fee,
    total: fee != null ? amount + fee : null,
    defaultRate: TRANSFER_FEE_RATES.DEFAULT,
  });
});

// Transaction verification page — proves a tx is mined on the EVM ledger.
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const _addrFromTopic = (t) => t ? "0x" + t.slice(-40) : null;

app.get("/verify/:txHash", async (req, res) => {
  try {
    const { tx, receipt, blockNumber, blockTimestamp, confirmations } = await wallets.getReceipt(req.params.txHash);
    // Decode ERC-20 Transfer events so token payments show real movement,
    // not just "0 ETH".
    const transfers = [];
    if (receipt) {
      const tokenDecimals = Number(process.env.TOKEN_DECIMALS || 6);
      for (const log of receipt.logs || []) {
        if (log.topics?.[0] === TRANSFER_TOPIC && log.topics.length >= 3) {
          transfers.push({
            token: log.address,
            from: _addrFromTopic(log.topics[1]),
            to: _addrFromTopic(log.topics[2]),
            value: ethers.formatUnits(log.data || "0x0", tokenDecimals),
          });
        }
      }
    }
    res.render("verify", {
      txHash: req.params.txHash,
      found: Boolean(receipt),
      tx: tx ? {
        from: tx.from, to: tx.to, nonce: tx.nonce,
        value: ethers.formatEther(tx.value),
        valueRaw: tx.value.toString(),
        gasPrice: tx.gasPrice ? ethers.formatUnits(tx.gasPrice, "gwei") : null,
        gasLimit: tx.gasLimit?.toString(),
        maxFeePerGas: tx.maxFeePerGas ? ethers.formatUnits(tx.maxFeePerGas, "gwei") : null,
        type: tx.type, chainId: tx.chainId?.toString(),
        blockNumber: tx.blockNumber, transactionIndex: tx.index,
        data: tx.data && tx.data !== "0x" ? tx.data : null,
      } : null,
      receipt: receipt ? {
        status: receipt.status === 1 ? "SUCCESS" : "FAILED",
        blockNumber, gasUsed: receipt.gasUsed.toString(),
        gasUsedPct: receipt.gasUsed && tx?.gasLimit ? ((Number(receipt.gasUsed) / Number(tx.gasLimit)) * 100).toFixed(1) : null,
        confirmations,
        blockTimestamp,
        contractAddress: receipt.contractAddress,
        logs: receipt.logs.length,
        blockHash: receipt.blockHash,
        effectiveGasPrice: receipt.effectiveGasPrice ? ethers.formatUnits(receipt.effectiveGasPrice, "gwei") : null,
        transactionIndex: receipt.index,
        cumulativeGasUsed: receipt.cumulativeGasUsed?.toString(),
      } : null,
      transfers,
    });
  } catch (e) {
    res.status(500).render("verify", { txHash: req.params.txHash, found: false, error: e.message });
  }
});

// Fee quote (mirrors on-chain FeeEngine)
app.get("/api/quote", (req, res) => {
  const amount = Number(req.query.amount);
  const country = req.query.country || "";
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: "amount must be a positive number" });
  }
  res.json(gatewayService.quote(amount, countryCode(country)));
});

// Create a blockchain payment (DAML agreement + on-chain escrow)
app.post("/api/payments", async (req, res) => {
  const { buyer, merchant, amount, currency, senderCountry, invoiceRef } = req.body || {};
  if (!buyer || !merchant || !amount || Number(amount) <= 0) {
    return res.status(400).json({ error: "buyer, merchant and positive amount are required" });
  }
  try {
    const record = await gatewayService.createPayment({
      buyer, merchant, amount: Number(amount),
      currency, senderCountry, invoiceRef,
    });
    res.status(201).json(record);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Faucet: transfer real test tokens on the EVM ledger (MockUSDC)
app.post("/api/accounts/fund", async (req, res) => {
  const { address, amount } = req.body || {};
  if (!address || !amount || Number(amount) <= 0) {
    return res.status(400).json({ error: "address and positive amount are required" });
  }
  try {
    const result = await gatewayService.faucet(address, Number(amount));
    refreshRecordedBalances(address);
    res.json(result);
  } catch (err) {
    res.status(503).json({ error: err.message });
  }
});

// List persisted gateway payments
app.get("/api/payments", async (req, res) => {
  res.json(await gatewayService.listPayments());
});

// Payment detail (merged view of both ledgers)
app.get("/api/payments/:id", async (req, res) => {
  res.json(await gatewayService.getPayment(req.params.id));
});

// State transitions
app.post("/api/payments/:id/confirm", async (req, res) => {
  res.json(await gatewayService.confirmDelivery(req.params.id));
});
app.post("/api/payments/:id/dispute", async (req, res) => {
  res.json(await gatewayService.raiseDispute(req.params.id, req.body?.reason));
});
app.post("/api/payments/:id/resolve", async (req, res) => {
  const { outcome, splitBps } = req.body || {};
  res.json(await gatewayService.resolveDispute(req.params.id, outcome, Number(splitBps) || 0));
});
app.post("/api/payments/:id/expire", async (req, res) => {
  res.json(await gatewayService.expire(req.params.id));
});

// ====== Start Server ======
dbReady.then(async () => {
  // One-time admin provisioning: set ADMIN_EMAIL + ADMIN_PASSWORD in .env.
  // The account is created once with role "admin"; if it already exists it
  // is left untouched, and self-registration can never create an admin.
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (adminEmail && adminPassword) {
    try {
      await usersDB.get(adminEmail);
      console.log(`ℹ️  Admin account already exists: ${adminEmail}`);
    } catch {
      const passwordHash = await bcrypt.hash(adminPassword, 12);
      await usersDB.insert(
        { name: "Administrator", email: adminEmail, passwordHash, role: "admin", country: "", balance: 0 },
        adminEmail
      );
      console.log(`✅ Admin account provisioned: ${adminEmail}`);
    }
  }

  // Demo balances: on a fresh chain redeploy every wallet reads 0 — restore
  // each wallet's last recorded balance (data/balances.json) instead of a
  // flat 10,000, so deductions persist across resets exactly like the
  // transaction logs do. While the chain is alive it stays the source of
  // truth and the record is refreshed from it. Best-effort.
  (async () => {
    try {
      const all = await usersDB.list({ include_docs: true });
      for (const row of all.rows || []) {
        const u = row.doc;
        if (!u?.walletAddress) continue;
        const w = String(u.walletAddress).toLowerCase();
        // Gas: fresh chains zero ETH too — top up any wallet below the
        // minimum so it can still sign transactions.
        try {
          if (await wallets.ensureGas(u.walletAddress)) {
            console.log(`⛽ restored gas for ${u.email}`);
          }
        } catch (e) { console.warn(`⚠️ gas restore skipped for ${u.email}:`, e.message); }
        try {
          const bal = await wallets.balanceOf(u.walletAddress);
          const have = parseFloat(bal.formatted) || 0;
          const rec = await getBalanceRecord(w);
          if (have > 0.000001) {
            // Live chain — refresh the persisted record (self-heals drift).
            await saveBalanceRecord(w, { musdc: have, tiUsdc: rec?.tiUsdc });
          } else {
            const want = rec?.musdc ?? 10000;
            if (want > 0.000001) {
              await gatewayService.faucet(u.walletAddress, want);
              console.log(`💰 restored ${u.email}: mUSDC → ${want}`);
            }
          }
        } catch (e) { console.warn(`⚠️ mUSDC restore skipped for ${u.email}:`, e.message); }
        try {
          if (ti.isConfigured()) {
            const tb = await ti.tiBalance({ walletAddress: u.walletAddress });
            const th = parseFloat(tb.formatted) || 0;
            const rec = await getBalanceRecord(w);
            if (th > 0.000001) {
              await saveBalanceRecord(w, { musdc: rec?.musdc, tiUsdc: th });
            } else {
              const want = rec?.tiUsdc ?? 10000;
              if (want > 0.000001) {
                await ti.fundUserTiUsdc(u, want);
                console.log(`💰 restored ${u.email}: TI-USDC → ${want}`);
              }
            }
          }
        } catch (e) { console.warn(`⚠️ TI-USDC restore skipped for ${u.email}:`, e.message); }
      }
    } catch (e) { console.warn("⚠️ balance restore routine failed:", e.message); }
  })();

  app.listen(PORT, () => {
    console.log(`🚀 TransactChain Gateway running at http://localhost:${PORT}`);
    console.log(`   Settlement ledger: ${process.env.EVM_RPC_URL ? "EVM configured" : "mock fallback"}`);
    console.log(`   Workflow ledger:   ${process.env.DAML_LEDGER_URL ? "DAML configured" : "mock fallback"}`);
    console.log(`   Database:          ${dbMode}${dbMode === "in-memory" ? " (file-backed — persists in data/*.json)" : ""}`);
  });
});
