const os = require("os");
const crypto = require("crypto");
const { Pool } = require("pg");
const { summarizeFlows, pnlOf } = require("./flows");

let pool;

/** API secrets are sealed with AES-256-GCM under a key derived from KEY_ENCRYPTION_SECRET, and never logged. */
function encryptionKey() {
  const secret = process.env.KEY_ENCRYPTION_SECRET;
  if (!secret || secret.length < 32) throw new Error("KEY_ENCRYPTION_SECRET is not set (32+ characters)");
  return crypto.createHash("sha256").update(secret).digest();
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return { ciphertext: ciphertext.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}

function decrypt(row) {
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(row.secret_iv, "base64"));
  decipher.setAuthTag(Buffer.from(row.secret_tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(row.secret_ciphertext, "base64")), decipher.final()]).toString("utf8");
}

function getPool() {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  const local = /localhost|127\.0\.0\.1/.test(connectionString);
  pool = new Pool({ connectionString, max: 5, ssl: local ? undefined : { rejectUnauthorized: false } });
  return pool;
}

async function migrate() {
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      api_key TEXT NOT NULL UNIQUE,
      secret_ciphertext TEXT NOT NULL,
      secret_iv TEXT NOT NULL,
      secret_tag TEXT NOT NULL,
      started_equity DOUBLE PRECISION,
      peak_equity DOUBLE PRECISION,
      last_rebalance_day TEXT,
      halted BOOLEAN NOT NULL DEFAULT FALSE,
      paused_reason TEXT,
      last_error TEXT,
      last_run_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await getPool().query("CREATE INDEX IF NOT EXISTS accounts_owner ON accounts (owner_id)");
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS book TEXT");
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS owner_email TEXT");
  // Per-account run lease, so two running copies of the bot (a Render deploy overlaps old and new) never
  // trade or close the same account at once.
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS run_lock_until TIMESTAMPTZ");
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS run_lock_owner TEXT");
  // The engine book (its decisionDate) the account last traded to the end. An account is due until it has
  // traded the current book, so a new book is traded even on a day the account already ran.
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS last_book_date TEXT");
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS activity (
      id BIGSERIAL PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      book TEXT,
      account_id TEXT,
      owner_id TEXT,
      kind TEXT NOT NULL,
      symbol TEXT,
      side TEXT,
      quantity DOUBLE PRECISION,
      price DOUBLE PRECISION,
      notional_usd DOUBLE PRECISION,
      equity DOUBLE PRECISION,
      ok BOOLEAN,
      detail TEXT
    )
  `);
  await getPool().query("CREATE INDEX IF NOT EXISTS activity_book_at ON activity (book, at DESC)");
  await getPool().query("CREATE INDEX IF NOT EXISTS activity_account_at ON activity (account_id, at DESC)");
  // Money moved into or out of the BingX perpetual account (flows.js), so P&L can leave it out.
  // One row per exchange record: exchange_id is "<incomeType>:<tranId>", unique per account.
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS account_flows (
      id BIGSERIAL PRIMARY KEY,
      account_id TEXT NOT NULL,
      exchange_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('deposit', 'withdrawal')),
      amount DOUBLE PRECISION NOT NULL CHECK (amount > 0),
      income_type TEXT,
      exchange_time TIMESTAMPTZ NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (account_id, exchange_id)
    )
  `);
  // Sync state: when the last sync finished, the exchange time it read up to, and from when the stored
  // flows are known to be complete (BingX keeps only 3 months).
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS flows_synced_at TIMESTAMPTZ");
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS flows_synced_to TIMESTAMPTZ");
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS flows_covered_from TIMESTAMPTZ");
}

/** Store flows from flows.parseIncomeRows; a flow already stored is skipped. Returns how many were new. */
async function saveFlows(accountId, flows) {
  if (!flows || flows.length === 0) return 0;
  const result = await getPool().query(
    `INSERT INTO account_flows (account_id, exchange_id, kind, amount, income_type, exchange_time)
     SELECT $1, f.exchange_id, f.kind, f.amount, f.income_type, to_timestamp(f.time_ms / 1000.0)
       FROM unnest($2::text[], $3::text[], $4::float8[], $5::text[], $6::float8[])
            AS f(exchange_id, kind, amount, income_type, time_ms)
     ON CONFLICT (account_id, exchange_id) DO NOTHING`,
    [
      accountId,
      flows.map((f) => f.exchangeId),
      flows.map((f) => f.kind),
      flows.map((f) => f.amount),
      flows.map((f) => f.incomeType || null),
      flows.map((f) => f.time),
    ]
  );
  return result.rowCount;
}

async function markFlowsSynced(accountId, { syncedTo, coveredFrom }) {
  await getPool().query(
    `UPDATE accounts
        SET flows_synced_at = NOW(),
            flows_synced_to = to_timestamp($2 / 1000.0),
            flows_covered_from = to_timestamp($3 / 1000.0)
      WHERE id = $1`,
    [accountId, syncedTo, coveredFrom]
  );
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** One row per connect, rebalance, order, skip, halt, or failure. Secrets are never written. */
async function recordActivity(event) {
  try {
    await getPool().query(
      `INSERT INTO activity (book, account_id, owner_id, kind, symbol, side, quantity, price, notional_usd, equity, ok, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        event.book || null,
        event.accountId || null,
        event.ownerId || null,
        String(event.kind || "event").slice(0, 40),
        event.symbol || null,
        event.side || null,
        num(event.quantity),
        num(event.price),
        num(event.notionalUsd),
        num(event.equity),
        typeof event.ok === "boolean" ? event.ok : null,
        event.detail ? String(event.detail).slice(0, 2000) : null,
      ]
    );
  } catch (error) {
    console.error("activity", error.message);
  }
}

async function listActivity({ book, accountId, kind, limit } = {}) {
  const where = [];
  const params = [];
  if (book) {
    params.push(book);
    where.push(`book = $${params.length}`);
  }
  if (accountId) {
    params.push(accountId);
    where.push(`account_id = $${params.length}`);
  }
  if (kind) {
    params.push(kind);
    where.push(`kind = $${params.length}`);
  }
  params.push(Math.min(Math.max(Number(limit) || 100, 1), 1000));
  const result = await getPool().query(
    `SELECT id, at, book, account_id, owner_id, kind, symbol, side, quantity, price, notional_usd, equity, ok, detail
     FROM activity ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY at DESC
     LIMIT $${params.length}`,
    params
  );
  return result.rows;
}

function numOrNull(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Connected accounts and their recorded book, without keys or secrets.
 *
 * pnl = aum - startEquity - (deposits - withdrawals). Deposits and withdrawals are BingX transfers into or out
 * of the perpetual account after the start-equity reading and no later than the equity reading `aum` is from.
 * An account whose transfers were never synced keeps pnl = aum - startEquity, with flowsSyncedAt null.
 * flowsComplete is false when the account started before the oldest flow BingX still keeps (3 months).
 */
async function adminOverview() {
  const result = await getPool().query(`
    SELECT a.id,
           a.owner_id,
           a.owner_email,
           COALESCE(NULLIF(a.book, ''), 'flywheel') AS book,
           a.halted,
           a.last_run_at,
           a.flows_synced_at,
           a.flows_covered_from,
           COALESCE(a.started_equity, (SELECT equity FROM activity WHERE account_id = a.id AND equity IS NOT NULL ORDER BY at ASC LIMIT 1)) AS start_equity,
           CASE WHEN a.started_equity IS NOT NULL THEN a.created_at
                ELSE (SELECT at FROM activity WHERE account_id = a.id AND equity IS NOT NULL ORDER BY at ASC LIMIT 1) END AS start_at,
           COALESCE(SUM(act.notional_usd) FILTER (WHERE act.kind = 'order' AND act.ok IS TRUE), 0)::float8 AS volume,
           (SELECT equity FROM activity WHERE account_id = a.id AND equity IS NOT NULL ORDER BY at DESC LIMIT 1) AS aum,
           (SELECT at FROM activity WHERE account_id = a.id AND equity IS NOT NULL ORDER BY at DESC LIMIT 1) AS aum_at
    FROM accounts a
    LEFT JOIN activity act ON act.account_id = a.id
    GROUP BY a.id
    ORDER BY MIN(a.created_at) ASC
  `);
  const flowRows = await getPool().query(
    `SELECT f.account_id, f.kind, f.amount, f.exchange_time
       FROM account_flows f JOIN accounts a ON a.id = f.account_id
      WHERE a.flows_synced_at IS NOT NULL`
  );
  const flowsByAccount = new Map();
  for (const flow of flowRows.rows) {
    const list = flowsByAccount.get(flow.account_id) || [];
    list.push({ kind: flow.kind, amount: Number(flow.amount), time: flow.exchange_time });
    flowsByAccount.set(flow.account_id, list);
  }
  return overviewFrom(result.rows, flowsByAccount);
}

/** The overview's arithmetic, separate from the queries so it can be tested without a database. */
function overviewFrom(accountRows, flowsByAccount = new Map()) {
  const rows = accountRows.map((row) => {
    const volume = Number(row.volume) || 0;
    const startEquity = numOrNull(row.start_equity);
    const aum = numOrNull(row.aum);
    const synced = row.flows_synced_at != null;
    const flows = synced ? summarizeFlows(flowsByAccount.get(row.id) || [], { startAt: row.start_at, aumAt: row.aum_at }) : null;
    const coveredFrom = row.flows_covered_from ? new Date(row.flows_covered_from).getTime() : null;
    const startAt = row.start_at ? new Date(row.start_at).getTime() : null;
    return {
      id: row.id,
      ownerId: row.owner_id || null,
      email: row.owner_email || null,
      label: String(row.id).slice(0, 8),
      book: row.book,
      halted: row.halted,
      lastRunAt: row.last_run_at,
      volume,
      startEquity,
      aum,
      pnl: pnlOf({ aum, startEquity, netDeposits: flows ? flows.netDeposits : null }),
      fees: 0,
      unrealized: null,
      deposits: flows ? flows.deposits : null,
      withdrawals: flows ? flows.withdrawals : null,
      netDeposits: flows ? flows.netDeposits : null,
      flowsSyncedAt: synced ? row.flows_synced_at : null,
      // False: the account started before the oldest transfer BingX keeps, so earlier ones may be missing.
      flowsComplete: synced ? coveredFrom != null && startAt != null && coveredFrom <= startAt : null,
    };
  });
  const pnls = rows.map((row) => row.pnl).filter((value) => value != null);
  const aums = rows.map((row) => row.aum).filter((value) => value != null);
  const deposits = rows.map((row) => row.deposits).filter((value) => value != null);
  const withdrawals = rows.map((row) => row.withdrawals).filter((value) => value != null);
  return {
    unit: "USDT",
    feeBps: 0,
    accounts: rows.length,
    volume: rows.reduce((sum, row) => sum + row.volume, 0),
    pnl: pnls.length ? pnls.reduce((sum, value) => sum + value, 0) : null,
    aum: aums.length ? aums.reduce((sum, value) => sum + value, 0) : null,
    fees: 0,
    unrealized: null,
    deposits: deposits.length ? deposits.reduce((sum, value) => sum + value, 0) : null,
    withdrawals: withdrawals.length ? withdrawals.reduce((sum, value) => sum + value, 0) : null,
    rows,
  };
}

async function activitySummary() {
  const result = await getPool().query(`
    SELECT COALESCE(book, 'untagged') AS book,
           kind,
           count(*)::int AS events,
           count(DISTINCT account_id)::int AS accounts,
           coalesce(sum(notional_usd) FILTER (WHERE ok IS TRUE AND kind = 'order'), 0)::float8 AS filled_notional_usd
    FROM activity
    GROUP BY 1, 2
    ORDER BY 1, 2
  `);
  return result.rows;
}

/** One BingX key per account; reconnecting the same key updates it and clears a pause, not a halt. */
async function saveAccount({ ownerId, ownerEmail, apiKey, apiSecret, equity, book = "flywheel" }) {
  const sealed = encrypt(apiSecret);
  const existing = await getPool().query("SELECT id FROM accounts WHERE api_key = $1", [apiKey]);
  if (existing.rows[0]) {
    const id = existing.rows[0].id;
    await getPool().query(
      `UPDATE accounts SET owner_id = $2, secret_ciphertext = $3, secret_iv = $4, secret_tag = $5,
              paused_reason = NULL, last_error = NULL, book = COALESCE($6, book),
              owner_email = COALESCE($7, owner_email)
        WHERE id = $1`,
      [id, ownerId, sealed.ciphertext, sealed.iv, sealed.tag, book, ownerEmail || null]
    );
    return id;
  }
  const id = crypto.randomUUID();
  await getPool().query(
    `INSERT INTO accounts (id, owner_id, api_key, secret_ciphertext, secret_iv, secret_tag, started_equity, peak_equity, book, owner_email)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9)`,
    [id, ownerId, apiKey, sealed.ciphertext, sealed.iv, sealed.tag, equity, book, ownerEmail || null]
  );
  return id;
}

async function getAccount(id) {
  const result = await getPool().query("SELECT * FROM accounts WHERE id = $1", [id]);
  return result.rows[0] || null;
}

/** The owner's most recent account, so a new device or login can restore it from their id alone. */
async function accountByOwner(ownerId) {
  const result = await getPool().query(
    "SELECT * FROM accounts WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 1",
    [ownerId]
  );
  return result.rows[0] || null;
}

async function secretOf(row) {
  return decrypt(row);
}

/** Accounts the daily run trades: not halted by the drawdown stop and not paused by a key problem. */
async function listTradable() {
  const result = await getPool().query(
    "SELECT * FROM accounts WHERE halted = FALSE AND paused_reason IS NULL ORDER BY created_at ASC"
  );
  return result.rows;
}

/** `lastBookDate` is written only when given; leaving it out keeps the stored value. */
async function markRun(id, { peakEquity, lastRebalanceDay, halted, lastError, pausedReason = null, lastBookDate = null }) {
  await getPool().query(
    `UPDATE accounts
        SET peak_equity = $2, last_rebalance_day = $3, halted = $4, last_error = $5, paused_reason = $6,
            last_book_date = COALESCE($7::text, last_book_date), last_run_at = NOW()
      WHERE id = $1`,
    [id, peakEquity, lastRebalanceDay, halted, lastError, pausedReason, lastBookDate]
  );
}

/**
 * Coins the bot has a successful order for on this account (activity kind 'order', ok), from their
 * BingX symbols (BTC-USDT -> BTC). One query per account run.
 */
async function tradedCoins(accountId) {
  const result = await getPool().query(
    "SELECT DISTINCT symbol FROM activity WHERE account_id = $1 AND kind = 'order' AND ok IS TRUE AND symbol LIKE '%-USDT'",
    [accountId]
  );
  return result.rows.map((row) => String(row.symbol).replace(/-USDT$/, ""));
}

async function deleteAccount(id) {
  await getPool().query("DELETE FROM accounts WHERE id = $1", [id]);
}

function publicAccount(row) {
  if (!row) return null;
  const key = row.api_key || "";
  return {
    accountId: row.id,
    apiKeyHint: key.length > 8 ? `${key.slice(0, 4)}…${key.slice(-4)}` : "••••",
    halted: row.halted,
    pausedReason: row.paused_reason,
    startedEquity: row.started_equity,
    peakEquity: row.peak_equity,
    lastRebalanceDay: row.last_rebalance_day,
    lastBookDate: row.last_book_date ?? null,
    lastRunAt: row.last_run_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    book: row.book || "flywheel",
    ownerId: row.owner_id || null,
  };
}

/** This process. A lease is only ever extended or released by the process that took it. */
const LOCK_OWNER = `${os.hostname()}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
/** Long enough for a full run; the run renews it before every order, so a slow run never outlives it. */
const RUN_LEASE_SECONDS = 600;

/**
 * Take the account's run lease if no one holds it (or it has expired). Returns the account row read in the
 * same statement, or null when the lease is held elsewhere or the account does not exist.
 */
async function claimRun(id, seconds = RUN_LEASE_SECONDS) {
  const result = await getPool().query(
    `UPDATE accounts
        SET run_lock_until = NOW() + make_interval(secs => $3), run_lock_owner = $2
      WHERE id = $1 AND (run_lock_until IS NULL OR run_lock_until < NOW())
      RETURNING *`,
    [id, LOCK_OWNER, seconds]
  );
  return result.rows[0] || null;
}

/**
 * Extend a lease this process still holds. False when it has expired and been taken by another copy, or the
 * account is gone: the caller must stop trading the account.
 */
async function renewRun(id, seconds = RUN_LEASE_SECONDS) {
  const result = await getPool().query(
    `UPDATE accounts
        SET run_lock_until = NOW() + make_interval(secs => $3)
      WHERE id = $1 AND run_lock_owner = $2 AND run_lock_until > NOW()`,
    [id, LOCK_OWNER, seconds]
  );
  return result.rowCount > 0;
}

async function releaseRun(id) {
  await getPool().query(
    "UPDATE accounts SET run_lock_until = NULL, run_lock_owner = NULL WHERE id = $1 AND run_lock_owner = $2",
    [id, LOCK_OWNER]
  );
}

module.exports = {
  migrate,
  claimRun,
  renewRun,
  releaseRun,
  saveAccount,
  getAccount,
  accountByOwner,
  secretOf,
  listTradable,
  markRun,
  tradedCoins,
  deleteAccount,
  publicAccount,
  getPool,
  recordActivity,
  listActivity,
  activitySummary,
  adminOverview,
  overviewFrom,
  saveFlows,
  markFlowsSynced,
};
