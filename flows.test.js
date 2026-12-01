// Deposits and withdrawals are not profit or loss. No network and no database here.
const test = require("node:test");
const assert = require("node:assert/strict");
const flows = require("./flows");
const store = require("./store");

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 10, 1); // 2026-11-01, the start-equity reading in these tests

test("only transfers and trial funds in USDT are money moved; trading results are not", () => {
  const parsed = flows.parseIncomeRows([
    { incomeType: "TRANSFER", income: "500", asset: "USDT", time: T0 + 1, tranId: "a" },
    { incomeType: "TRANSFER", income: "-120.5", asset: "USDT", time: T0 + 2, tranId: "b" },
    { incomeType: "TRANSFER", income: "500", asset: "USDT", time: T0 + 1, tranId: "a" }, // repeated
    { incomeType: "TRIAL_FUND", income: "10", asset: "USDT", time: T0 + 3, tranId: "c" },
    { incomeType: "REALIZED_PNL", income: "80", asset: "USDT", time: T0 + 4, tranId: "d" },
    { incomeType: "FUNDING_FEE", income: "-1.2", asset: "USDT", time: T0 + 5, tranId: "e" },
    { incomeType: "TRADING_FEE", income: "-3", asset: "USDT", time: T0 + 6, tranId: "f" },
    { incomeType: "INSURANCE_CLEAR", income: "-50", asset: "USDT", time: T0 + 7, tranId: "g" },
    { incomeType: "TRANSFER", income: "9", asset: "VST", time: T0 + 8, tranId: "h" },
    { incomeType: "TRANSFER", income: "0", asset: "USDT", time: T0 + 9, tranId: "i" },
    { incomeType: "TRANSFER", income: "abc", asset: "USDT", time: T0 + 9, tranId: "j" },
    { incomeType: "TRANSFER", income: "7", time: T0 + 10 }, // no asset or tranId
    null,
  ]);
  assert.deepEqual(parsed, [
    { exchangeId: "TRANSFER:a", incomeType: "TRANSFER", kind: "deposit", amount: 500, time: T0 + 1 },
    { exchangeId: "TRANSFER:b", incomeType: "TRANSFER", kind: "withdrawal", amount: 120.5, time: T0 + 2 },
    { exchangeId: "TRIAL_FUND:c", incomeType: "TRIAL_FUND", kind: "deposit", amount: 10, time: T0 + 3 },
    { exchangeId: `TRANSFER:${T0 + 10}:7`, incomeType: "TRANSFER", kind: "deposit", amount: 7, time: T0 + 10 },
  ]);
  assert.deepEqual(flows.parseIncomeRows(undefined), []);
  assert.deepEqual(flows.parseIncomeRows({}), []);
});

/** A fake signed client: answers income requests from `rows`, honouring incomeType, time and limit. */
function fakeClient(rows, { fail = false } = {}) {
  const calls = [];
  return {
    calls,
    async get(path, params) {
      calls.push({ path, ...params });
      if (fail) return { status: 200, body: { code: 100419, msg: "IP not in whitelist" } };
      const data = rows
        .filter((r) => r.incomeType === params.incomeType && r.time >= params.startTime && r.time <= params.endTime)
        .slice(0, params.limit);
      return { status: 200, body: { code: 0, data } };
    },
  };
}

test("the fund flow is read per type in 7-day windows, and a full page is split rather than cut short", async () => {
  const many = Array.from({ length: 1500 }, (_, i) => ({ incomeType: "TRANSFER", income: "1", asset: "USDT", time: T0 + i * 1000, tranId: `t${i}` }));
  const client = fakeClient([...many, { incomeType: "REALIZED_PNL", income: "5", asset: "USDT", time: T0 + 5, tranId: "p" }]);
  const result = await flows.fetchFlows(client, { startTime: T0 - DAY, endTime: T0 + 13 * DAY, gapMs: 0 });
  assert.equal(result.length, 1500, "every transfer, none twice");
  assert.ok(client.calls.every((c) => c.path === "/openApi/swap/v2/user/income" && c.limit === 1000));
  assert.ok(client.calls.every((c) => c.endTime - c.startTime < 7 * DAY));
  assert.deepEqual([...new Set(client.calls.map((c) => c.incomeType))], ["TRANSFER", "TRIAL_FUND"]);
  assert.ok(!client.calls.some((c) => c.incomeType === "REALIZED_PNL"));
});

test("the first sync backfills from a day before the start reading; later ones go on from the last", () => {
  const now = T0 + 10 * DAY;
  assert.deepEqual(flows.syncWindow({ created_at: new Date(T0) }, now), { startTime: T0 - DAY, endTime: now, coveredFrom: T0 - DAY });
  const later = flows.syncWindow({ created_at: new Date(T0), flows_synced_to: new Date(T0 + 9 * DAY), flows_covered_from: new Date(T0 - DAY) }, now);
  assert.equal(later.startTime, T0 + 9 * DAY - 6 * 60 * 60 * 1000, "re-reads a few hours for late records");
  assert.equal(later.coveredFrom, T0 - DAY, "coverage is kept");
});

test("an account older than BingX's 3 months is read from the oldest kept flow and marked incomplete", () => {
  const now = T0 + 200 * DAY;
  const first = flows.syncWindow({ created_at: new Date(T0) }, now);
  assert.equal(first.startTime, now - flows.LOOKBACK_MS);
  assert.ok(first.coveredFrom > T0, "coverage starts after the start reading");
  // A sync gap longer than BingX keeps also restarts coverage.
  const gap = flows.syncWindow({ created_at: new Date(T0), flows_synced_to: new Date(T0 + DAY), flows_covered_from: new Date(T0 - DAY) }, now);
  assert.equal(gap.coveredFrom, now - flows.LOOKBACK_MS);
});

test("a sync stores the flows and its state; a failed one stores nothing and never throws", async () => {
  const saved = [];
  const marked = [];
  store.saveFlows = async (id, list) => { saved.push([id, list]); return list.length; };
  store.markFlowsSynced = async (id, state) => { marked.push([id, state]); };
  const now = T0 + 3 * DAY;
  const row = { id: "acc-1", created_at: new Date(T0) };
  const ok = await flows.syncAccountFlows(row, fakeClient([{ incomeType: "TRANSFER", income: "-40", asset: "USDT", time: T0 + DAY, tranId: "w" }]), { now, gapMs: 0 });
  assert.deepEqual(ok, { ok: true, saved: 1 });
  assert.equal(saved[0][1][0].kind, "withdrawal");
  assert.deepEqual(marked, [["acc-1", { syncedTo: now, coveredFrom: T0 - DAY }]]);

  const failed = await flows.syncAccountFlows(row, fakeClient([], { fail: true }), { now, gapMs: 0 });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /whitelist/);
  assert.equal(marked.length, 1, "the cursor does not move after a failure");
});

const account = (fields) => ({
  id: "aaaaaaaa-0000-0000-0000-000000000001",
  owner_id: "did:privy:x",
  owner_email: null,
  book: "flywheel",
  halted: false,
  last_run_at: null,
  volume: 0,
  start_equity: 1000,
  start_at: new Date(T0),
  aum: 1100,
  aum_at: new Date(T0 + 10 * DAY),
  flows_synced_at: new Date(T0 + 10 * DAY),
  flows_covered_from: new Date(T0 - DAY),
  ...fields,
});

test("a deposit after the start is not profit, a withdrawal is not loss, flows before the start are ignored", () => {
  const id = account().id;
  const list = [
    { kind: "deposit", amount: 500, time: new Date(T0 - 1000) }, // before the start reading: already in startEquity
    { kind: "deposit", amount: 300, time: new Date(T0 + DAY) },
    { kind: "withdrawal", amount: 200, time: new Date(T0 + 2 * DAY) },
    { kind: "deposit", amount: 999, time: new Date(T0 + 11 * DAY) }, // after the aum reading: not in aum yet
  ];
  const overview = store.overviewFrom([account({ aum: 1150 })], new Map([[id, list]]));
  const row = overview.rows[0];
  assert.equal(row.deposits, 300);
  assert.equal(row.withdrawals, 200);
  assert.equal(row.netDeposits, 100);
  assert.equal(row.pnl, 50, "1150 - 1000 - (300 - 200)");
  assert.equal(row.flowsComplete, true);
  assert.equal(overview.pnl, 50);
  assert.equal(overview.deposits, 300);
  assert.equal(overview.withdrawals, 200);

  // Withdrawing half with no trading: no loss.
  const out = store.overviewFrom([account({ aum: 500 })], new Map([[id, [{ kind: "withdrawal", amount: 500, time: new Date(T0 + DAY) }]]]));
  assert.equal(out.rows[0].pnl, 0);
  // Doubling the account with no trading: no profit.
  const inn = store.overviewFrom([account({ aum: 2000 })], new Map([[id, [{ kind: "deposit", amount: 1000, time: new Date(T0 + DAY) }]]]));
  assert.equal(inn.rows[0].pnl, 0);
});

test("an account never synced keeps today's P&L, with its flow fields null; totals sum the rows", () => {
  const synced = account();
  const never = account({ id: "bbbbbbbb-0000-0000-0000-000000000002", flows_synced_at: null, flows_covered_from: null, start_equity: 200, aum: 260 });
  const overview = store.overviewFrom([synced, never], new Map([[synced.id, [{ kind: "deposit", amount: 40, time: new Date(T0 + DAY) }]], [never.id, [{ kind: "deposit", amount: 99, time: new Date(T0 + DAY) }]]]));
  const [a, b] = overview.rows;
  assert.equal(a.pnl, 60);
  assert.equal(b.pnl, 60, "260 - 200, flows not applied");
  assert.equal(b.deposits, null);
  assert.equal(b.withdrawals, null);
  assert.equal(b.netDeposits, null);
  assert.equal(b.flowsSyncedAt, null);
  assert.equal(b.flowsComplete, null);
  assert.equal(overview.pnl, 120, "the sum of the rows");
  assert.equal(overview.deposits, 40);
  assert.equal(overview.withdrawals, 0);
  for (const key of ["id", "ownerId", "email", "label", "book", "halted", "lastRunAt", "volume", "startEquity", "aum", "pnl", "fees", "unrealized"]) {
    assert.ok(key in a, `row keeps ${key}`);
  }
  for (const key of ["unit", "feeBps", "accounts", "volume", "pnl", "aum", "fees", "unrealized", "rows"]) {
    assert.ok(key in overview, `overview keeps ${key}`);
  }
  assert.equal(store.overviewFrom([]).deposits, null);
  assert.equal(store.overviewFrom([]).pnl, null);
});

test("an account that started before BingX's retention is flagged incomplete", () => {
  const overview = store.overviewFrom([account({ flows_covered_from: new Date(T0 + 5 * DAY) })], new Map());
  assert.equal(overview.rows[0].flowsComplete, false);
  assert.equal(overview.rows[0].pnl, 100);
});

test("no start equity or no aum still gives a null P&L", () => {
  assert.equal(flows.pnlOf({ aum: null, startEquity: 100, netDeposits: 5 }), null);
  assert.equal(flows.pnlOf({ aum: 100, startEquity: null, netDeposits: 5 }), null);
  assert.equal(flows.pnlOf({ aum: 110, startEquity: 100, netDeposits: null }), 10);
});
