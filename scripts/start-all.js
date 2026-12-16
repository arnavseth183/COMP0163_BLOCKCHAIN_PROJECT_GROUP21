/**
 * start-all.js — one-command local bootstrap for TransactChain.
 *
 * Works on any machine with Node.js (+ optional DAML SDK / JDK for the
 * workflow ledger).  Brings up, in order:
 *
 *   1. .env            — created from .env.example if missing; fills in the
 *                        Hardhat dev relayer key and a random session secret.
 *   2. Hardhat node    — local EVM chain on :8545
 *   3. Contracts       — deploy.js + deploy-trustinvoice.js + seed-ti-demo.js
 *                        (each writes its addresses back into .env)
 *   4. DAML sandbox    — `daml build` + `daml start` (JSON API :7575), then
 *                        party allocation + .env party IDs (skipped with a
 *                        warning if the DAML SDK is not installed)
 *   5. Express app     — node server.js on :3000
 *
 * Everything is re-runnable: contracts deploy to deterministic local
 * addresses and the DAML sandbox is ephemeral by design.
 *
 *   node scripts/start-all.js          (or: npm run dev)
 *   Ctrl+C stops every child process.
 */
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const http = require("http");

const ROOT = path.join(__dirname, "..");
const DAML_DIR = path.join(ROOT, "daml");
const ENV_PATH = path.join(ROOT, ".env");
const ENV_EXAMPLE = path.join(ROOT, ".env.example");

// Hardhat node's default mnemonic — account #0. Dev-only, never a real key.
const HARDHAT_RELAYER_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

const PARTY_HINTS = ["Buyer", "Merchant", "GatewayOperator", "Regulator", "FeeManager"];
const LEDGER_PORT_CANDIDATES = [6865, 6869, 6868]; // daml start picks one

const children = [];
// Processes deliberately left running on shutdown so chain state survives
// restarts — currently only the Hardhat node (in-memory EVM ledger).
const keepAlive = new Set();
function shutdown(code = 0) {
  for (const c of children) {
    if (keepAlive.has(c)) continue;
    try { c.kill(); } catch { /* already dead */ }
  }
  if (keepAlive.size) {
    console.log("\nℹ️  Hardhat node left running on :8545 so balances and chain state persist.");
    console.log("   To wipe the chain, stop it manually, then run `npm run dev` again.");
  }
  process.exit(code);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

function log(step, msg) {
  console.log(`\n=== [${step}] ${msg}`);
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || ROOT,
      shell: true, // resolves .cmd shims (npx, daml) on Windows; harmless elsewhere
      env: { ...process.env, ...(opts.env || {}) },
    });
    child.stdout.on("data", (d) => process.stdout.write(d));
    child.stderr.on("data", (d) => process.stderr.write(d));
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")} exited ${code}`))
    );
  });
}

function spawnBackground(cmd, args, opts = {}) {
  const child = spawn(cmd, args, {
    cwd: opts.cwd || ROOT,
    shell: true,
    env: { ...process.env, ...(opts.env || {}) },
    stdio: opts.stdio || "inherit",
  });
  children.push(child);
  child.on("exit", (code) => {
    if (code && !shuttingDown) {
      console.error(`\n⚠️  background process exited (${code}): ${cmd} ${args.join(" ")}`);
    }
  });
  return child;
}
let shuttingDown = false;
process.on("exit", () => { shuttingDown = true; });

function httpOk(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode < 500);
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
  });
}

async function waitFor(url, label, timeoutMs = 120000, intervalMs = 1500) {
  const start = Date.now();
  process.stdout.write(`Waiting for ${label} (${url})`);
  while (Date.now() - start < timeoutMs) {
    if (await httpOk(url)) {
      console.log(" — up");
      return true;
    }
    process.stdout.write(".");
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  console.log(" — TIMEOUT");
  return false;
}

// ---------- contract reuse ----------
// If the Hardhat node is still running with contracts already deployed,
// redeploying would create fresh tokens and wipe every balance. Check the
// addresses stored in .env for live bytecode and skip deployment when the
// whole set is present — chain state (balances, txs) then persists.
function envGet(key) {
  if (!fs.existsSync(ENV_PATH)) return "";
  const m = fs.readFileSync(ENV_PATH, "utf8").match(new RegExp(`^${key}=(.*)$`, "m"));
  return m ? m[1].trim() : "";
}

function rpcCall(method, params) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const req = http.request({
      host: "127.0.0.1", port: 8545, path: "/", method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => { try { resolve(JSON.parse(data).result); } catch (e) { reject(e); } });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function contractsAlreadyDeployed() {
  const keys = ["TOKEN_ADDRESS", "GATEWAY_ADDRESS", "TI_REGISTRY", "TI_USDC"];
  const addrs = keys.map(envGet);
  if (addrs.some((a) => !a)) return false;
  try {
    for (const a of addrs) {
      const code = await rpcCall("eth_getCode", [a, "latest"]);
      if (!code || code === "0x") return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ---------- .env ----------
function upsertEnv(key, value) {
  let lines = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf8").split(/\r?\n/) : [];
  const idx = lines.findIndex((l) => l.startsWith(key + "="));
  const line = `${key}=${value}`;
  if (idx >= 0) lines[idx] = line;
  else lines.push(line);
  fs.writeFileSync(ENV_PATH, lines.join("\n"));
}

function ensureEnv() {
  log("env", "Preparing .env");
  if (!fs.existsSync(ENV_PATH)) {
    if (!fs.existsSync(ENV_EXAMPLE)) throw new Error(".env.example missing — cannot bootstrap");
    fs.copyFileSync(ENV_EXAMPLE, ENV_PATH);
    console.log("Created .env from .env.example");
  }
  const env = fs.readFileSync(ENV_PATH, "utf8");
  if (!/^RELAYER_PRIVATE_KEY=\S/m.test(env)) {
    upsertEnv("RELAYER_PRIVATE_KEY", HARDHAT_RELAYER_KEY);
    console.log("Set RELAYER_PRIVATE_KEY to the Hardhat dev account (local chain only)");
  }
  if (!/^SESSION_SECRET=\S/m.test(env) || env.includes("change-me")) {
    upsertEnv("SESSION_SECRET", require("crypto").randomBytes(24).toString("hex"));
    console.log("Generated a random SESSION_SECRET");
  }
}

// ---------- DAML helpers ----------
function findDaml() {
  for (const cmd of ["daml", "daml.cmd"]) {
    const r = spawnSync(cmd, ["version"], { shell: true, stdio: "ignore" });
    if (!r.error && r.status === 0) return cmd;
  }
  return null;
}

async function damlLedgerAllocate(port) {
  const args = [
    "ledger", "allocate-parties",
    "--host", "localhost", "--port", String(port),
    ...PARTY_HINTS,
  ];
  const res = spawnSync("daml", args, { cwd: DAML_DIR, shell: true, encoding: "utf8", timeout: 90000 });
  return { ok: res.status === 0, out: (res.stdout || "") + (res.stderr || "") };
}

async function listDamlParties() {
  // Unsigned JWT — Canton sandbox accepts alg:"none" tokens.
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const token = `${b64({ alg: "none" })}.${b64({
    sub: "start-all", ledgerId: "sandbox", applicationId: "application",
    actAs: [], readAs: [],
  })}.`;
  try {
    const res = await fetch("http://localhost:7575/v1/parties", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return [];
    return (await res.json()).result || [];
  } catch {
    return [];
  }
}

async function setupDaml() {
  log("daml", "Configuring DAML workflow ledger");
  const damlBin = findDaml();
  if (!damlBin) {
    console.log("⚠️  'daml' CLI not found on PATH — skipping DAML ledger.");
    console.log("   Install the DAML SDK (JDK 17+ required), then re-run. The app");
    console.log("   will still start; the workflow leg will report offline.");
    return;
  }

  if (!(await waitFor("http://localhost:7575/readyz", "DAML JSON API", 5000, 1000))) {
    log("daml", "Building and starting Canton sandbox");
    await run(damlBin, ["build"], { cwd: DAML_DIR });
    spawnBackground(damlBin, ["start", "--open-browser", "no", "--start-navigator", "false"], {
      cwd: DAML_DIR,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Pipe daml start output through so the user sees progress.
    const last = children[children.length - 1];
    last.stdout?.on("data", (d) => process.stdout.write(d));
    last.stderr?.on("data", (d) => process.stderr.write(d));
    if (!(await waitFor("http://localhost:7575/readyz", "DAML JSON API", 180000))) {
      console.log("⚠️  DAML sandbox did not come up — continuing without it.");
      return;
    }
  } else {
    console.log("DAML JSON API already running — reusing it.");
  }

  // Ensure the five workflow parties exist, then read back their IDs.
  let allocated = false;
  for (const port of LEDGER_PORT_CANDIDATES) {
    const r = await damlLedgerAllocate(port);
    if (r.ok) { allocated = true; break; }
  }
  if (!allocated) console.log("⚠️  party allocation failed on all candidate ports — check daml start output");

  const parties = await listDamlParties();
  const envKeys = {
    Buyer: "DAML_BUYER_PARTY",
    Merchant: "DAML_MERCHANT_PARTY",
    GatewayOperator: "DAML_OPERATOR_PARTY",
    Regulator: "DAML_REGULATOR_PARTY",
    FeeManager: "DAML_FEE_MANAGER_PARTY",
  };
  let wrote = 0;
  for (const [hint, key] of Object.entries(envKeys)) {
    const p = parties.find((x) => String(x.identifier || "").startsWith(hint + "::"));
    if (p) { upsertEnv(key, p.identifier); wrote++; }
  }
  console.log(wrote === 5
    ? "Wrote 5 DAML party IDs to .env"
    : `⚠️  only resolved ${wrote}/5 party IDs — check /v1/parties`);
}

// ---------- main ----------
async function main() {
  console.log("TransactChain — universal local bootstrap\n");

  ensureEnv();

  log("evm", "Checking Hardhat local node");
  if (!(await waitFor("http://127.0.0.1:8545", "Hardhat node", 5000, 1000))) {
    // Invoke the Hardhat CLI directly (no npx/shell wrapper) so Ctrl+C kills it cleanly.
    const hh = spawnBackground("node", [
      path.join("node_modules", "hardhat", "internal", "cli", "cli.js"), "node",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    // Keep the chain alive across restarts — killing it would wipe all
    // balances and force a redeploy on the next `npm run dev`.
    keepAlive.add(hh);
    hh.stdout?.on("data", (d) => process.stdout.write(d));
    hh.stderr?.on("data", (d) => process.stderr.write(d));
    if (!(await waitFor("http://127.0.0.1:8545", "Hardhat node", 60000))) {
      throw new Error("Hardhat node failed to start on :8545");
    }
  } else {
    console.log("Hardhat node already running on :8545 — reusing it.");
  }

  if (await contractsAlreadyDeployed()) {
    console.log("Contracts already deployed on the running chain — reusing them.");
    console.log("Balances, invoices and transaction history persist across restarts.");
  } else {
    log("evm", "Deploying contracts (writes addresses to .env)");
    await run("npx", ["hardhat", "run", "scripts/deploy.js", "--network", "localhost"]);
    await run("npx", ["hardhat", "run", "scripts/deploy-trustinvoice.js", "--network", "localhost"]);
    await run("npx", ["hardhat", "run", "scripts/seed-ti-demo.js", "--network", "localhost"]);
  }

  await setupDaml();

  log("app", "Starting Express server");
  spawnBackground("node", ["server.js"], { stdio: "inherit" });

  console.log(`\n✅ TransactChain is running:`);
  console.log(`   App:        http://localhost:${process.env.PORT || 3000}`);
  console.log(`   EVM:        http://127.0.0.1:8545`);
  console.log(`   DAML JSON:  http://localhost:7575`);
  console.log(`\nPress Ctrl+C to stop everything.\n`);
}

main().catch((e) => {
  console.error(`\n❌ Bootstrap failed: ${e.message}`);
  shutdown(1);
});
