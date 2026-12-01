// Money moved into and out of the user's BingX perpetual (USDT-M swap) account, so P&L can leave it out.
//
// Source: GET /openApi/swap/v2/user/income (BingX "Get Fund Flow"). Parameters: incomeType, startTime,
// endTime (ms), limit (default 100, max 1000). Without startTime/endTime it answers the last 7 days only,
// and BingX keeps only the last 3 months. It has no cursor, so a window that comes back full is split in two.
// Rate limit 5/s per UID. Response rows: { symbol, incomeType, income (signed string), asset, info, time, tranId, tradeId }.
//
// Counted as money moved (positive income = deposit, negative = withdrawal):
//   TRANSFER   - transfers between the swap account and the user's other BingX accounts (how deposits arrive
//                and withdrawals leave the perpetual account).
//   TRIAL_FUND - trial-fund bonuses credited (and reclaimed) by BingX: not earned by trading.
// Never counted: REALIZED_PNL, FUNDING_FEE, TRADING_FEE, INSURANCE_CLEAR, ADL, SYSTEM_DEDUCTION, GTD_PRICE.
// Those are the result of trading, which is exactly what P&L should show.
const { bingxError } = require("./bingx");

const FLOW_TYPES = ["TRANSFER", "TRIAL_FUND"];
const INCOME_PATH = "/openApi/swap/v2/user/income";
const PAGE_LIMIT = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** BingX keeps fund flows for 3 months; ask for a little less so the oldest window is never refused. */
const LOOKBACK_MS = 90 * DAY_MS - 60 * 60 * 1000;
const WINDOW_MS = 7 * DAY_MS;
/** Each incremental sync re-reads this much before the last one, in case BingX posts a flow late. */
const OVERLAP_MS = 6 * 60 * 60 * 1000;
/** The first sync starts this long before the start-equity reading. */
const BACKFILL_MARGIN_MS = DAY_MS;
/** 5 requests a second per UID at most. */
const CALL_GAP_MS = 250;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Income rows to flows: only transfer-like types, in USDT, with a non-zero amount and a time. */
function parseIncomeRows(data) {
  const rows = Array.isArray(data) ? data : [];
  const flows = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const incomeType = String(row.incomeType || "").toUpperCase();
    if (!FLOW_TYPES.includes(incomeType)) continue;
    const asset = String(row.asset || "USDT").toUpperCase();
    if (asset !== "USDT") continue;
    const income = Number(row.income);
    const time = Number(row.time);
    if (!Number.isFinite(income) || income === 0 || !Number.isFinite(time) || time <= 0) continue;
    const tranId = row.tranId != null && String(row.tranId) !== "" ? String(row.tranId) : `${time}:${row.income}`;
    const exchangeId = `${incomeType}:${tranId}`.slice(0, 200);
    if (seen.has(exchangeId)) continue;
    seen.add(exchangeId);
    flows.push({
      exchangeId,
      incomeType,
      kind: income > 0 ? "deposit" : "withdrawal",
      amount: Math.abs(income),
      time,
    });
  }
  return flows;
}

/**
 * Every transfer-like flow between startTime and endTime (inclusive, ms). Throws on any refused call, so a
 * partial read is never stored as if it were complete.
 */
async function fetchFlows(client, { startTime, endTime, gapMs = CALL_GAP_MS }) {
  const out = [];
  const read = async (incomeType, from, to) => {
    if (gapMs) await sleep(gapMs);
    const response = await client.get(INCOME_PATH, { incomeType, startTime: from, endTime: to, limit: PAGE_LIMIT });
    const error = bingxError(response);
    if (error) throw new Error(`fund flow: ${error}`);
    const data = Array.isArray(response.body.data) ? response.body.data : [];
    if (data.length >= PAGE_LIMIT && to - from > 1000) {
      const mid = Math.floor((from + to) / 2);
      await read(incomeType, from, mid);
      await read(incomeType, mid + 1, to);
      return;
    }
    out.push(...parseIncomeRows(data));
  };
  for (const incomeType of FLOW_TYPES) {
    for (let from = startTime; from <= endTime; from += WINDOW_MS) {
      await read(incomeType, from, Math.min(from + WINDOW_MS - 1, endTime));
    }
  }
  const unique = new Map();
  for (const flow of out) if (!unique.has(flow.exchangeId)) unique.set(flow.exchangeId, flow);
  return [...unique.values()];
}

const msOf = (value) => {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Number(value);
  return Number.isFinite(ms) ? ms : null;
};

/**
 * The window the next sync reads, from the account row: the first sync backfills from a day before the
 * account was connected (its start-equity reading); later ones go on from the last sync. Both are clamped to
 * BingX's 3-month retention, and `coveredFrom` says from when the stored flows are known to be complete.
 */
function syncWindow(row, now = Date.now()) {
  const oldest = now - LOOKBACK_MS;
  const syncedTo = msOf(row.flows_synced_to);
  const priorCovered = msOf(row.flows_covered_from);
  if (syncedTo == null) {
    const startAt = msOf(row.created_at) ?? now;
    const want = startAt - BACKFILL_MARGIN_MS;
    const startTime = Math.max(want, oldest);
    return { startTime, endTime: now, coveredFrom: startTime };
  }
  const want = syncedTo - OVERLAP_MS;
  const startTime = Math.max(want, oldest);
  // A gap longer than BingX keeps leaves a hole: completeness can only be claimed from here on.
  const coveredFrom = want < oldest ? startTime : priorCovered ?? startTime;
  return { startTime, endTime: now, coveredFrom };
}

/**
 * Read and store the account's transfers. Never throws: a failure is logged (no secrets) and the sync is
 * simply tried again on the next run. Returns { ok, saved } or { ok: false, error }.
 */
async function syncAccountFlows(row, client, { now = Date.now(), gapMs } = {}) {
  const label = String(row?.id || "").slice(0, 8);
  // Required here, not at the top: store.js uses this module's pure functions for the overview.
  const store = require("./store");
  try {
    const window = syncWindow(row, now);
    const flows = await fetchFlows(client, { ...window, gapMs });
    const saved = await store.saveFlows(row.id, flows);
    await store.markFlowsSynced(row.id, { syncedTo: window.endTime, coveredFrom: window.coveredFrom });
    if (saved) console.log(`flows ${label} saved=${saved}`);
    return { ok: true, saved };
  } catch (error) {
    console.error(`flows ${label} failed: ${error.message || error}`);
    return { ok: false, error: error.message || String(error) };
  }
}

/**
 * Deposits and withdrawals that count against P&L: after the start-equity reading, and no later than the
 * equity reading `aum` comes from (a transfer after it is not in `aum` yet).
 */
function summarizeFlows(flows, { startAt, aumAt }) {
  const start = msOf(startAt);
  const end = msOf(aumAt);
  let deposits = 0;
  let withdrawals = 0;
  for (const flow of flows || []) {
    const time = msOf(flow.time);
    if (time == null) continue;
    if (start != null && time <= start) continue;
    if (end != null && time > end) continue;
    if (flow.kind === "deposit") deposits += Number(flow.amount) || 0;
    else if (flow.kind === "withdrawal") withdrawals += Number(flow.amount) || 0;
  }
  return { deposits, withdrawals, netDeposits: deposits - withdrawals };
}

/** P&L from start equity, net of money moved in and out. Without a sync, it is today's plain difference. */
function pnlOf({ aum, startEquity, netDeposits }) {
  if (aum == null || startEquity == null) return null;
  return aum - startEquity - (netDeposits ?? 0);
}

module.exports = {
  FLOW_TYPES,
  LOOKBACK_MS,
  parseIncomeRows,
  fetchFlows,
  syncWindow,
  syncAccountFlows,
  summarizeFlows,
  pnlOf,
};
