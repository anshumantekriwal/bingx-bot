// One copy of the bot at a time per account: the run lease. A Render deploy runs the old and new instance
// side by side; shark-bot saw both rebalance the same accounts a minute apart on 2026-11-12.
const test = require("node:test");
const assert = require("node:assert/strict");
const https = require("https");
const { EventEmitter } = require("events");
const store = require("./store");
const { UNIVERSE } = require("./book");
const rb = require("./rebalance");

const ID = "4d39ae0d-1111-2222-3333-444455556666";
/** Today's engine book over the first eight coins: four long, four short. */
function engineBook() {
  const weights = Object.fromEntries(UNIVERSE.slice(0, 8).map((coin, index) => [coin, index % 2 ? -0.09 : 0.09]));
  return { ok: true, book: { version: "brake-market", decisionDate: "2026-11-27", tradeDate: rb.utcDay(), mode: "trade", weights } };
}

/** Fake BingX: records every request path and answers like a funded, flat, one-way account. */
function exchange() {
  const calls = [];
  https.request = (options, callback) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {};
    req.end = () =>
      setImmediate(() => {
        const [path] = options.path.split("?");
        calls.push(`${options.method} ${path}`);
        let data = {};
        if (path === "/openApi/swap/v3/user/balance") data = [{ asset: "USDT", equity: "10000" }];
        else if (path === "/openApi/swap/v2/user/positions") data = [];
        else if (path === "/openApi/swap/v1/positionSide/dual") data = { dualSidePosition: "false" };
        else if (path === "/openApi/swap/v2/quote/contracts") {
          data = UNIVERSE.map((coin) => ({ symbol: `${coin}-USDT`, status: 1, quantityPrecision: 4, tradeMinQuantity: 0.0001, tradeMinUSDT: 1 }));
        } else if (path === "/openApi/swap/v1/ticker/price") {
          data = UNIVERSE.map((coin) => ({ symbol: `${coin}-USDT`, price: "100" }));
        }
        const res = new EventEmitter();
        res.statusCode = 200;
        callback(res);
        res.emit("data", JSON.stringify({ code: 0, data }));
        res.emit("end");
      });
    return req;
  };
  return calls;
}

const ORDER = "POST /openApi/swap/v2/trade/order";

function stubStore({ lease = true, lastDay = null, lastBook = null, renewals = Infinity } = {}) {
  const row = { id: ID, book: "flywheel", owner_id: "did:privy:x", api_key: "FAKEKEYFAKEKEYFAKE", peak_equity: 10000, last_rebalance_day: lastDay, last_book_date: lastBook, halted: false, paused_reason: null };
  const log = [];
  let renewed = 0;
  store.getAccount = async () => (log.includes("delete") ? null : { ...row });
  store.claimRun = async () => { log.push("claim"); return lease ? { ...row } : null; };
  store.renewRun = async () => { renewed += 1; log.push("renew"); return renewed <= renewals; };
  store.releaseRun = async () => { log.push("release"); };
  store.deleteAccount = async () => { log.push("delete"); };
  store.secretOf = async () => "FAKESECRETFAKESECRET";
  store.recordActivity = async () => {};
  store.tradedCoins = async () => [];
  store.markRun = async () => { log.push("markRun"); };
  store.saveFlows = async () => 0;
  store.markFlowsSynced = async () => {};
  return log;
}

test("an account leased by another copy is skipped and nothing is sent to BingX", async () => {
  const calls = exchange();
  const log = stubStore({ lease: false });
  const result = await rb.rebalanceAccount(ID, { due: true, bookResult: engineBook() });
  assert.deepEqual(result, { skipped: true, locked: true });
  assert.deepEqual(calls, [], "no BingX call at all");
  assert.ok(!log.includes("release"), "a lease it never took is not released");
});

test("an account another copy already finished this book on is skipped after taking the lease", async () => {
  const calls = exchange();
  const log = stubStore({ lastDay: rb.utcDay(), lastBook: "2026-11-27" });
  const result = await rb.rebalanceAccount(ID, { due: true, bookResult: engineBook() });
  assert.deepEqual(result, { skipped: true, done: true });
  assert.deepEqual(calls, []);
  assert.deepEqual(log, ["claim", "release"]);
});

test("a full run renews the lease before every order and releases it at the end", async () => {
  const calls = exchange();
  const log = stubStore();
  const result = await rb.rebalanceAccount(ID, { due: true, bookResult: engineBook() });
  assert.equal(result.error, undefined, result.error);
  const orders = calls.filter((call) => call === ORDER).length;
  assert.ok(orders > 0, "the book is opened");
  assert.equal(log.filter((entry) => entry === "renew").length, orders, "one renewal per order");
  assert.equal(log[0], "claim");
  assert.equal(log.at(-1), "release");
});

test("a run that loses its lease stops before the next order and does not record the day", async () => {
  const calls = exchange();
  const log = stubStore({ renewals: 2 });
  const result = await rb.rebalanceAccount(ID, { due: true, bookResult: engineBook() });
  assert.equal(result.leaseLost, true);
  assert.equal(result.placed, 2);
  assert.equal(calls.filter((call) => call === ORDER).length, 2, "exactly the orders sent before the lease was lost");
  assert.ok(!log.includes("markRun"), "the copy that took over owns the account's record now");
});

test("the lease is released when a run fails", async () => {
  exchange();
  const log = stubStore();
  store.secretOf = async () => { throw new Error("bad decrypt"); };
  const result = await rb.rebalanceAccount(ID, { due: true, bookResult: engineBook() });
  assert.equal(result.error, "bad decrypt");
  assert.equal(log.at(-1), "release");
});

test("disconnect deletes while holding the lease and closes nothing unless asked", async () => {
  const calls = exchange();
  const log = stubStore();
  const result = await rb.disconnectAccount(ID);
  assert.equal(result.disconnected, true);
  assert.deepEqual(log, ["claim", "delete"], "deleted under the lease; nothing can reopen positions in between");
  assert.deepEqual(calls, []);
});

test("disconnect waits for a running rebalance and answers 409 if it does not finish", async () => {
  exchange();
  const log = stubStore({ lease: false });
  await assert.rejects(rb.disconnectAccount(ID, { waitMs: 1500 }), (error) => error.status === 409);
  assert.ok(!log.includes("delete"), "the account is not deleted mid-run");
});
