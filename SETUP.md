# TransactChain — Setup & Run Guide

Everything you need to install and run the project on a fresh machine.

---

## 1. Prerequisites (install these FIRST)

| Software | Version | Where to get it |
|---|---|---|
| **Node.js** | 20 LTS or newer | https://nodejs.org |
| **JDK (Java)** | 17 or newer | https://adoptium.net |
| **DAML SDK** | 2.10.6 | https://github.com/digital-asset/daml/releases — download `daml-sdk-2.10.6-windows.tar.gz` (or `.zip`), extract it, and add its `bin` folder to your system **PATH** |

> **Note:** The DAML SDK is only needed for the Canton business-ledger leg. Without it the app still runs, but dual-ledger payments will show the DAML leg as offline.

### Verify installs (open a NEW terminal after installing)

```powershell
node --version     # should print v20.x or higher
daml version       # should list SDK 2.10.6
java -version      # should show 17.x or higher
```

If `daml` says "command not found", the SDK `bin` folder is not on PATH — fix that before continuing.

---

## 2. One-time project setup

```powershell
cd <project-folder>        # the folder containing package.json

npm install                # installs Node dependencies (first time only)
cd daml
daml build                 # compiles the DAML contracts (first time only)
cd ..
npx hardhat compile        # compiles the Solidity contracts (first time only)
```

---

## 3. Run it

### Easy way — one command starts EVERYTHING

```powershell
cd <project-folder>
npm run dev
```

This single command automatically:

1. Creates `.env` from `.env.example` (first run only)
2. Starts the **Hardhat EVM chain** on `http://127.0.0.1:8545`
3. **Deploys all smart contracts** (PaymentGateway, MockUSDC, vault, splitter, milestone, recurring, TRUST-INVOICE suite) and writes their addresses to `.env`
4. Builds and starts the **DAML/Canton sandbox** (Ledger API `:6865`, JSON API `:7575`)
5. Allocates the 5 workflow parties (Buyer, Merchant, GatewayOperator, Regulator, FeeManager)
6. Starts the **Express app** on http://localhost:3000

Wait for the message `✅ TransactChain is running`, then open **http://localhost:3000** in your browser.

> **Smart reuse:** if contracts are already deployed on the running chain, `npm run dev` skips redeployment — balances, invoices and transaction history persist across restarts.

**Stop everything:** press `Ctrl+C` in that terminal.

### Manual way — 4 terminals (if you prefer control)

Keep all 4 terminals open. Order matters: chain first, then deploy, then DAML, then app.

**Terminal 1 — EVM chain:**
```powershell
cd <project-folder>
npx hardhat node
```
*Ready when you see:* `Started HTTP and WebSocket JSON-RPC server at http://127.0.0.1:8545/`

**Terminal 2 — deploy contracts:**
```powershell
cd <project-folder>
npx hardhat run scripts/deploy.js --network localhost
npx hardhat run scripts/deploy-trustinvoice.js --network localhost
npx hardhat run scripts/seed-ti-demo.js --network localhost
```
*Ready when you see:* contract addresses printed and written to `.env` (run all three, in order).

**Terminal 3 — DAML ledger:**
```powershell
cd <project-folder>\daml
daml start --open-browser no --start-navigator false
```
*Ready when you see:* the sandbox listening (Ledger API `:6865`, JSON API `:7575`).

Then, once the JSON API is up (~30 s), in a **second** daml terminal:
```powershell
cd <project-folder>\daml
daml ledger allocate-parties --host localhost --port 6865 Buyer Merchant GatewayOperator Regulator FeeManager
```
*Ready when you see:* party IDs printed. (`npm run dev` does this automatically; manually you must do it once per fresh sandbox.)

**Terminal 4 — app:**
```powershell
cd <project-folder>
npm start
```
*Ready when you see:* `🚀 TransactChain Gateway running at http://localhost:3000`

Open **http://localhost:3000** in your browser.

**Stopping:** press `Ctrl+C` in each terminal (reverse order is fine).

---

## 4. Accounts

- **Admin (read-only observer):** `admin@transactchain.local` / `Admin@12345`
  - Sees `/admin` (all accounts, transactions, invoices, payments) and `/status`
  - Cannot make transactions — every write returns 403
- **Register** any customer/bank account at `/register` — new wallets automatically receive **10,000 mUSDC + 10,000 TI-USDC** (test tokens) plus gas.

---

## 5. Ports used

| Port | Service |
|---|---|
| 3000 | Express web app |
| 8545 | Hardhat EVM node (JSON-RPC) |
| 6865 / 6868 | DAML sandbox (Ledger API / Admin API) |
| 7575 | DAML JSON API |
| 5984 | CouchDB (optional — app falls back to `data/*.json` file storage) |

---

## 6. Tests

```powershell
npx hardhat test        # 63 Solidity tests (contracts + TRUST-INVOICE)
```

---

## 7. Troubleshooting

| Problem | Fix |
|---|---|
| `Failed to bind ... 6868/6865/7575` | A DAML sandbox is already running — do NOT start a second one. Use `npm run dev` (it reuses running services) or stop the old one first |
| `address already in use :8545` or `:3000` | An old process is still running. Find it: `netstat -ano \| findstr :3000` then `taskkill /PID <pid> /F`, or just reuse it |
| `daml: command not found` | DAML SDK not on PATH — see prerequisites; app still runs without the DAML leg |
| Port conflicts | Check with `netstat -ano \| findstr :<port>` |
| Want a clean slate | Stop everything, delete the `data/` folder (users/transactions/payments), then `npm run dev` |
| Balances show 0 | Contracts were redeployed (fresh tokens). The server auto-refills empty wallets to 10,000 on startup — just restart the server |

**Golden rule:** "address already in use" / "Failed to bind" means something is already running — either reuse it or stop it first. Never run two `daml start` or two `hardhat node` at once.

---

## 7. What `npm run dev` does NOT need you to do

- No manual contract deployment
- No manual party allocation
- No manual `.env` editing (auto-generated)
- No manual seeding

Just install the three prerequisites once, run `npm install` + `daml build` + `npx hardhat compile` once, then `npm run dev` every time.
