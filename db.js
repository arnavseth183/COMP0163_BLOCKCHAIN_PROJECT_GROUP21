/**
 * Database adapter — CouchDB when available, in-memory fallback otherwise.
 *
 * The app degrades gracefully: if CouchDB at 127.0.0.1:5984 is not running,
 * an in-memory store with the same nano-like API ({ get, insert, list })
 * keeps registration/login/payments working for local demos.
 * Fallback data persists to data/<db>.json so accounts survive restarts
 * (delete the data/ folder to reset).
 */
const nano = require("nano")("http://admin:admin@127.0.0.1:5984");
const fetch = require("node-fetch");

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "data");

class MemoryDB {
  constructor(name) {
    this.name = name;
    this.docs = new Map();
    this.file = path.join(DATA_DIR, `${name}.json`);
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      for (const doc of raw) this.docs.set(doc._id, doc);
    } catch { /* no file yet or corrupt — start empty */ }
  }

  _persist() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify([...this.docs.values()], null, 2));
    } catch (e) {
      console.error(`⚠️ Could not persist ${this.name}:`, e.message);
    }
  }

  async get(id) {
    const doc = this.docs.get(id);
    if (!doc) {
      const err = new Error("not_found");
      err.status = 404;
      err.error = "not_found";
      throw err;
    }
    return { ...doc };
  }

  async insert(doc, id) {
    const key = id || doc._id || String(this.docs.size + 1);
    const existing = this.docs.get(key);

    // Update path: doc carries _id + _rev of an existing doc (mirrors
    // CouchDB insert semantics for revisions).
    if (existing) {
      if (doc._id === key && doc._rev && doc._rev === existing._rev) {
        const rev = "1-" + Math.random().toString(36).slice(2);
        const stored = { ...doc, _id: key, _rev: rev };
        this.docs.set(key, stored);
        this._persist();
        return { ok: true, id: key, rev };
      }
      const err = new Error("conflict");
      err.status = 409;
      err.error = "conflict";
      throw err;
    }

    const stored = { ...doc, _id: key, _rev: "1-" + Math.random().toString(36).slice(2) };
    this.docs.set(key, stored);
    this._persist();
    return { ok: true, id: key, rev: stored._rev };
  }

  async list(opts = {}) {
    const rows = [...this.docs.values()].map((d) => ({
      id: d._id,
      key: d._id,
      doc: opts.include_docs ? { ...d } : undefined,
    }));
    return { rows, total_rows: rows.length, offset: 0 };
  }

  async destroy() { this.docs.clear(); this._persist(); return { ok: true }; }
}

let couchAvailable = null; // tri-state: null = unknown

async function couchUp() {
  if (couchAvailable !== null) return couchAvailable;
  try {
    const res = await fetch("http://127.0.0.1:5984/_up", { timeout: 2000 });
    couchAvailable = res.ok;
  } catch {
    couchAvailable = false;
  }
  return couchAvailable;
}

const memoryStores = {};

/**
 * Get a database handle. Returns a nano db if CouchDB is reachable,
 * otherwise a per-name in-memory store.
 */
async function getDB(name) {
  if (await couchUp()) {
    return nano.db.use(name);
  }
  if (!memoryStores[name]) memoryStores[name] = new MemoryDB(name);
  return memoryStores[name];
}

module.exports = { getDB, couchUp };
