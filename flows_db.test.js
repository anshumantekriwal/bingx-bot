// Flow storage and the overview against a real Postgres. Needs TEST_DATABASE_URL pointed at a throwaway database.
const test = require("node:test");
const assert = require("node:assert/strict");

const URL = process.env.TEST_DATABASE_URL;
const DAY = 24 * 60 * 60 * 1000;

test("flows are stored once however often they are synced, and the overview nets them out of P&L", { skip: !URL }, async () => {
  process.env.DATABASE_URL = URL;
  process.env.KEY_ENCRYPTION_SECRET ||= "test-secret-test-secret-test-secret";
  const store = require("./store");
  const { parseIncomeRows } = require("./flows");
  await store.migrate();
  await store.migrate();
  const pool = store.getPool();
  const query = (sql, params) => pool.query(sql, params);
  const id = "22222222-3333-4444-5555-666666666666";
  const other = "22222222-3333-4444-5555-777777777777";
  await query("DELETE FROM account_flows WHERE account_id = ANY($1)", [[id, other]]);
  await query("DELETE FROM activity WHERE account_id = ANY($1)", [[id, other]]);
  await query("DELETE FROM accounts WHERE id = ANY($1)", [[id, other]]);

  const start = Date.now() - 10 * DAY;
  await query(
    `INSERT INTO accounts (id, owner_id, api_key, secret_ciphertext, secret_iv, secret_tag, started_equity, created_at)
     VALUES ($1, 'did:privy:t', 'k-flows-1', 'c', 'i', 't', 1000, to_timestamp($2 / 1000.0)),
            ($3, 'did:privy:u', 'k-flows-2', 'c', 'i', 't', 200, to_timestamp($2 / 1000.0))`,
    [id, start, other]
  );
  await query(
    `INSERT INTO activity (account_id, kind, equity, at) VALUES
       ($1, 'connect', 1000, to_timestamp($2 / 1000.0)),
       ($1, 'rebalance', 1150, to_timestamp($3 / 1000.0)),
       ($4, 'rebalance', 260, to_timestamp($3 / 1000.0))`,
    [id, start, start + 5 * DAY, other]
  );

  const flows = parseIncomeRows([
    { incomeType: "TRANSFER", income: "500", asset: "USDT", time: start - 60_000, tranId: "before" },
    { incomeType: "TRANSFER", income: "300", asset: "USDT", time: start + DAY, tranId: "in" },
    { incomeType: "TRANSFER", income: "-200", asset: "USDT", time: start + 2 * DAY, tranId: "out" },
    { incomeType: "TRANSFER", income: "999", asset: "USDT", time: start + 6 * DAY, tranId: "after-aum" },
  ]);
  assert.equal(await store.saveFlows(id, flows), 4);
  assert.equal(await store.saveFlows(id, flows), 0, "a repeat sync stores nothing new");
  assert.equal(await store.saveFlows(other, flows.slice(1, 2)), 1, "the same exchange id on another account is its own row");
  const stored = await query("SELECT kind, amount FROM account_flows WHERE account_id = $1 ORDER BY exchange_time", [id]);
  assert.deepEqual(stored.rows.map((r) => [r.kind, r.amount]), [["deposit", 500], ["deposit", 300], ["withdrawal", 200], ["deposit", 999]]);

  let overview = await store.adminOverview();
  let row = overview.rows.find((r) => r.id === id);
  assert.equal(row.flowsSyncedAt, null, "stored but never marked synced: today's P&L");
  assert.equal(row.pnl, 150);

  await store.markFlowsSynced(id, { syncedTo: Date.now(), coveredFrom: start - DAY });
  overview = await store.adminOverview();
  row = overview.rows.find((r) => r.id === id);
  assert.equal(row.deposits, 300);
  assert.equal(row.withdrawals, 200);
  assert.equal(row.netDeposits, 100);
  assert.equal(row.pnl, 50);
  assert.equal(row.flowsComplete, true);
  assert.ok(row.flowsSyncedAt);
  const otherRow = overview.rows.find((r) => r.id === other);
  assert.equal(otherRow.pnl, 60, "the other account was never synced");
  assert.equal(otherRow.deposits, null);

  await query("DELETE FROM account_flows WHERE account_id = ANY($1)", [[id, other]]);
  await query("DELETE FROM activity WHERE account_id = ANY($1)", [[id, other]]);
  await query("DELETE FROM accounts WHERE id = ANY($1)", [[id, other]]);
  await pool.end();
});
