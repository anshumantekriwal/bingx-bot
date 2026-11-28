// The bot trades the engine's daily book (agent-station GET /v1/bots/book). Fakes only: BingX is a stubbed
// https.request, the engine is a stubbed fetch, the database is a stubbed store.
const test = require("node:test");
const assert = require("node:assert/strict");
const https = require("https");
const { EventEmitter } = require("events");
const store = require("./store");
const rb = require("./rebalance");
const { fetchBook, bookFor } = require("./engine");

const ID = "7a1b2c3d-1111-2222-3333-444455556666";
const EQUITY = 10_000;

// Contract rules as BingX lists them (precision, minimum quantity, minimum USDT), and plausible prices.
const CONTRACTS = {
  APT: [1, 5.3], ARB: [1, 17.6], BCH: [2, 0.01], BTC: [4, 0.0001], CRV: [1, 11.7], JUP: [2, 8.65],
  VVV: [4, 0.0729], XPL: [2, 42.66], CASHCAT: [1, 46.5], "1000PEPE": [0, 574], ETH: [2, 0.01],
  NOPRICE: [0, 1], // listed, but the ticker has no price for it
  DOGE: [0, 1],
  WIF: [1, 1], // not in the old universe, never traded by the bot: a user's own coin in these tests
};
const PRICES = {
  APT: 1.5, ARB: 0.2, BCH: 500, BTC: 90_000, CRV: 0.4, JUP: 0.25, VVV: 3, XPL: 0.15, CASHCAT: 0.01, "1000PEPE": 0.0045, ETH: 3000, DOGE: 0.2, WIF: 2,
};

/** Today's real book (2026-11-28): ten coins at 0.09 each, gross 0.9. */
const REAL_WEIGHTS = {
  APT: -0.09, ARB: -0.09, BCH: 0.09, BTC: -0.09, CRV: -0.09, JUP: 0.09, VVV: 0.09, XPL: 0.09, CASHCAT: 0.09, "1000PEPE": -0.09,
};

function book(fields = {}) {
  return { ok: true, book: { version: "brake-market", decisionDate: "2026-11-27", tradeDate: rb.utcDay(), mode: "trade", weights: REAL_WEIGHTS, ...fields } };
}

/** Fake BingX. `positions` is signed quantity per coin. Records every call and every order's parameters. */
function exchange({ positions = {} } = {}) {
  const calls = [];
  const orders = [];
  https.request = (options, callback) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {};
    req.end = () =>
      setImmediate(() => {
        const [path, query = ""] = options.path.split("?");
        const params = Object.fromEntries(new URLSearchParams(query));
        calls.push(`${options.method} ${path}`);
        let data = {};
        if (path === "/openApi/swap/v3/user/balance") data = [{ asset: "USDT", equity: String(EQUITY) }];
        else if (path === "/openApi/swap/v2/user/positions") {
          data = Object.entries(positions).map(([coin, qty]) => ({ symbol: `${coin}-USDT`, positionSide: "BOTH", positionAmt: String(qty) }));
          data.push({ symbol: "1000PEPE-USDC", positionSide: "BOTH", positionAmt: "999" }); // not USDT: never touched
        } else if (path === "/openApi/swap/v1/positionSide/dual") data = { dualSidePosition: "false" };
        else if (path === "/openApi/swap/v2/quote/contracts") {
          data = Object.entries(CONTRACTS).map(([coin, [precision, minQty]]) => ({
            symbol: `${coin}-USDT`, status: 1, apiStateOpen: "true", quantityPrecision: precision, tradeMinQuantity: minQty, tradeMinUSDT: 2,
          }));
          data.push({ symbol: "1000PEPE-USDC", status: 1, quantityPrecision: 0, tradeMinQuantity: 1, tradeMinUSDT: 2 });
        } else if (path === "/openApi/swap/v1/ticker/price") {
          data = Object.entries(PRICES).map(([coin, price]) => ({ symbol: `${coin}-USDT`, price: String(price) }));
          data.push({ symbol: "1000PEPE-USDC", price: "0.0000045" });
        } else if (path === "/openApi/swap/v2/trade/order" && options.method === "POST") {
          orders.push({ symbol: params.symbol, side: params.side, quantity: Number(params.quantity), reduceOnly: params.reduceOnly === "true" });
          Object.defineProperty(orders.at(-1), "clientOrderId", { value: params.clientOrderId, enumerable: false });
          data = { order: { orderId: orders.length } };
        }
        const res = new EventEmitter();
        res.statusCode = 200;
        callback(res);
        res.emit("data", JSON.stringify({ code: 0, data }));
        res.emit("end");
      });
    return req;
  };
  return { calls, orders };
}

function stubStore({ lastDay = null, lastBook = null, traded = [] } = {}) {
  const row = { id: ID, book: "flywheel", owner_id: "did:privy:x", api_key: "FAKEKEYFAKEKEYFAKE", peak_equity: EQUITY, last_rebalance_day: lastDay, last_book_date: lastBook, last_error: null, halted: false, paused_reason: null };
  const marks = [];
  const activity = [];
  store.getAccount = async (id) => ({ ...row, id });
  store.claimRun = async (id) => ({ ...row, id });
  store.renewRun = async () => true;
  store.releaseRun = async () => {};
  store.secretOf = async () => "FAKESECRETFAKESECRET";
  store.recordActivity = async (event) => { activity.push(event); };
  store.markRun = async (id, fields) => { marks.push({ id, ...fields }); };
  store.tradedCoins = async () => traded;
  return { marks, activity };
}

/** Apply orders to positions, checking each reduce-only order only shrinks the position and never flips it. */
function applyOrders(positions, orders) {
  const out = { ...positions };
  for (const order of orders) {
    const coin = order.symbol.replace(/-USDT$/, "");
    const before = out[coin] || 0;
    const after = before + (order.side === "BUY" ? order.quantity : -order.quantity);
    if (order.reduceOnly) {
      assert.ok(Math.abs(after) <= Math.abs(before) + 1e-12, `${coin} reduce-only order grew the position`);
      assert.ok(after === 0 || Math.sign(after) === Math.sign(before), `${coin} reduce-only order flipped the position`);
    }
    out[coin] = Math.round(after * 1e8) / 1e8;
  }
  return out;
}

const silence = () => {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  return () => Object.assign(console, { log, error });
};

test("trades the engine book: every coin moves to its weight and a position outside the book is closed", async () => {
  const restore = silence();
  const start = { BTC: -0.005, ETH: 0.5 };
  const { orders } = exchange({ positions: start });
  const { marks } = stubStore();
  const result = await rb.rebalanceAccount(ID, { due: true, bookResult: book() });
  restore();
  assert.deepEqual(result.errors, []);
  assert.equal(result.mode, "trade");

  const end = applyOrders(start, orders);
  for (const [coin, weight] of Object.entries(REAL_WEIGHTS)) {
    const notional = end[coin] * PRICES[coin];
    assert.ok(Math.abs(notional - weight * EQUITY) <= Math.max(2, Math.abs(weight * EQUITY) * 0.01), `${coin} at ${notional}, wanted ${weight * EQUITY}`);
  }
  assert.equal(end.ETH, 0, "ETH is not in the book, so it is closed");
  assert.ok(orders.find((o) => o.symbol === "ETH-USDT").reduceOnly, "the close is reduce-only");
  assert.ok(!orders.some((o) => /USDC/.test(o.symbol)), "a USDC-margined position is never traded");
  const firstOpen = orders.findIndex((o) => !o.reduceOnly);
  assert.ok(orders.slice(firstOpen).every((o) => !o.reduceOnly), "reductions come before increases");
  assert.equal(marks.at(-1).lastRebalanceDay, rb.utcDay(), "the day is done");
  assert.equal(marks.at(-1).lastBookDate, "2026-11-27", "and the book is recorded as traded");
});

test("due means not yet traded this book: an account that ran today on the old rules is traded, one on this book is not", async () => {
  const restore = silence();
  const { orders } = exchange();
  const { marks } = stubStore();
  const OLD = "aaaaaaaa-1111-2222-3333-444455556666";
  const DONE = "bbbbbbbb-1111-2222-3333-444455556666";
  store.listTradable = async () => [
    { id: OLD, last_rebalance_day: rb.utcDay(), last_book_date: null },
    { id: DONE, last_rebalance_day: rb.utcDay(), last_book_date: "2026-11-27" },
  ];
  await rb.runDue({ fetch: async () => book() });
  // The re-check under the lease reads the fresh row, so a run that slipped through is skipped there too.
  store.claimRun = async (id) => ({ id, book: "flywheel", api_key: "K", peak_equity: EQUITY, last_rebalance_day: rb.utcDay(), last_book_date: "2026-11-27", halted: false, paused_reason: null });
  const recheck = await rb.rebalanceAccount(DONE, { due: true, bookResult: book() });
  restore();
  assert.deepEqual([...new Set(marks.map((mark) => mark.id))], [OLD], "only the account without this book ran");
  assert.equal(orders.length, Object.keys(REAL_WEIGHTS).length, "it traded the whole new book");
  assert.equal(marks.at(-1).lastBookDate, "2026-11-27");
  assert.equal(marks.at(-1).lastRebalanceDay, rb.utcDay(), "the day marker is still written");
  assert.deepEqual(recheck, { skipped: true, done: true });
  assert.ok(orders.every((o) => /^fe/.test(o.clientOrderId)), "engine-book orders never reuse the old rules' fw ids");
});

test("a run that ends with errors keeps the account due for the same book", async () => {
  const restore = silence();
  exchange();
  const { marks } = stubStore();
  // A coin with a contract but no price is an error, so the book is not recorded as traded.
  const result = await rb.rebalanceAccount(ID, { bookResult: book({ weights: { BTC: -0.09, NOPRICE: 0.09 } }), due: true });
  restore();
  assert.equal(result.errors.length, 1);
  assert.equal(marks.at(-1).lastBookDate, null, "not traded yet");
  assert.equal(marks.at(-1).lastRebalanceDay, null);
});

test("1000PEPE trades as BingX's 1000PEPE-USDT, sized by that contract's own price", async () => {
  const restore = silence();
  const { orders } = exchange();
  stubStore();
  await rb.rebalanceAccount(ID, { due: true, bookResult: book({ weights: { "1000PEPE": -0.09 } }) });
  restore();
  assert.deepEqual(orders, [{ symbol: "1000PEPE-USDT", side: "SELL", quantity: 200_000, reduceOnly: false }]);
  assert.ok(Math.abs(orders[0].quantity * PRICES["1000PEPE"] - 900) < 1e-6, "9% of 10,000 USDT, not 1000 times more or less");
});

test("a book for another day is not ready yet: nothing traded and the day stays open", async () => {
  const restore = silence();
  const { orders } = exchange({ positions: { ETH: 0.5 } });
  const { marks, activity } = stubStore();
  const result = await rb.rebalanceAccount(ID, { due: true, bookResult: book({ tradeDate: "2020-01-01" }) });
  restore();
  assert.match(result.noBook, /not ready yet/);
  assert.equal(orders.length, 0);
  assert.ok(marks.every((mark) => mark.lastRebalanceDay !== rb.utcDay()), "not marked done");
  assert.ok(activity.some((event) => event.kind === "skip" && /not ready yet/.test(event.detail)));
});

for (const [label, fake] of [
  ["a refused token (401)", async () => ({ status: 401, json: async () => ({ error: "Unauthorized" }) })],
  ["no book yet (404 NO_BOOK)", async () => ({ status: 404, json: async () => ({ code: "NO_BOOK" }) })],
  ["an unusable book (503 BOOK_UNUSABLE)", async () => ({ status: 503, json: async () => ({ code: "BOOK_UNUSABLE" }) })],
  ["a network failure", async () => { throw new Error("connect ECONNREFUSED"); }],
  ["a body that is not a book", async () => ({ status: 200, json: async () => ({ version: "brake-market", tradeDate: rb.utcDay(), mode: "yolo", weights: {} }) })],
  ["a weight that is not a number", async () => ({ status: 200, json: async () => ({ version: "brake-market", tradeDate: rb.utcDay(), mode: "trade", weights: { BTC: "0.09" } }) })],
]) {
  test(`${label}: nothing traded, the day stays open, the reason is recorded`, async () => {
    process.env.BOT_TOKEN = "t".repeat(40);
    const bookResult = await fetchBook({ fetchImpl: fake });
    assert.equal(bookResult.ok, false);
    const restore = silence();
    const { orders } = exchange({ positions: { ETH: 0.5 } });
    const { marks } = stubStore();
    const result = await rb.rebalanceAccount(ID, { due: true, bookResult });
    restore();
    assert.ok(result.noBook);
    assert.equal(orders.length, 0);
    assert.equal(marks.length, 1);
    assert.equal(marks[0].lastRebalanceDay, null, "the day is not marked done, so the loop retries");
    assert.match(marks[0].lastError, /^Nothing traded: engine book/);
  });
}

test("the book request carries the bot's token, goes to XADE_API_URL and gives up after the timeout", async () => {
  process.env.BOT_TOKEN = "t".repeat(40);
  process.env.XADE_API_URL = "https://engine.example.test/";
  let seen;
  const ok = await fetchBook({
    fetchImpl: async (url, init) => {
      seen = { url, auth: init.headers.Authorization, signal: init.signal };
      return { status: 200, json: async () => ({ version: "brake-market", decisionDate: "2026-11-27", tradeDate: "2026-11-28", mode: "trade", weights: REAL_WEIGHTS, receivedAt: "x" }) };
    },
  });
  delete process.env.XADE_API_URL;
  assert.equal(seen.url, "https://engine.example.test/v1/bots/book");
  assert.equal(seen.auth, `Bearer ${"t".repeat(40)}`);
  assert.ok(seen.signal, "the request has a timeout");
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.book.weights, REAL_WEIGHTS);
  assert.equal(bookFor(ok, "2026-11-28").ready, true);
  assert.equal(bookFor(ok, "2026-11-29").notYet, true);

  const keepAlive = setTimeout(() => {}, 5000); // AbortSignal.timeout's timer does not hold the process open
  const slow = await fetchBook({
    timeoutMs: 30,
    fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))),
  });
  clearTimeout(keepAlive);
  assert.deepEqual(slow, { ok: false, reason: "engine book request failed: timed out" });
});

test("the 15-minute loop fetches the book once per pass, not once per account", async () => {
  const restore = silence();
  const { orders } = exchange();
  stubStore();
  store.listTradable = async () => [
    { id: "aaaaaaaa-1111-2222-3333-444455556666", last_rebalance_day: null },
    { id: "bbbbbbbb-1111-2222-3333-444455556666", last_rebalance_day: null },
    { id: "cccccccc-1111-2222-3333-444455556666", last_rebalance_day: null },
  ];
  let fetches = 0;
  await rb.runDue({ fetch: async () => { fetches += 1; return { ok: false, reason: "engine book answered 404 NO_BOOK" }; } });
  restore();
  assert.equal(fetches, 1);
  assert.equal(orders.length, 0);
});

test("hold: no orders, but the day is done and recorded as hold", async () => {
  const restore = silence();
  const { orders } = exchange({ positions: { BTC: -0.01, ETH: 0.5 } });
  const { marks, activity } = stubStore();
  const result = await rb.rebalanceAccount(ID, { due: true, bookResult: book({ mode: "hold" }) });
  restore();
  assert.equal(result.mode, "hold");
  assert.equal(orders.length, 0);
  assert.equal(marks.at(-1).lastRebalanceDay, rb.utcDay());
  assert.ok(activity.some((event) => event.kind === "rebalance" && /^hold/.test(event.detail)));
});

test("reduce_only: positions only shrink toward their targets; nothing opens, grows or flips", async () => {
  const restore = silence();
  // BTC short twice its target; ETH not in the book; BCH short but the book is long; VVV long below target.
  const start = { BTC: -0.02, ETH: 0.5, BCH: -1, VVV: 100 };
  const { orders } = exchange({ positions: start });
  const { marks } = stubStore();
  await rb.rebalanceAccount(ID, { due: true, bookResult: book({ mode: "reduce_only" }) });
  restore();
  assert.ok(orders.length > 0);
  assert.ok(orders.every((o) => o.reduceOnly), "every order is reduce-only");
  const end = applyOrders(start, orders);
  assert.equal(end.BTC, -0.01, "shrinks to the target");
  assert.equal(end.ETH, 0, "a coin outside the book goes to 0");
  assert.equal(end.BCH, 0, "a flip stops at flat");
  assert.equal(end.VVV, 100, "a position below target does not grow");
  for (const coin of Object.keys(REAL_WEIGHTS)) if (!(coin in start)) assert.ok(!end[coin], `${coin} is not opened`);
  assert.equal(marks.at(-1).lastRebalanceDay, rb.utcDay());
});

test("flatten: every position goes to 0, whatever the weights say", async () => {
  const restore = silence();
  const start = { BTC: -0.01, ETH: 0.5, VVV: 100, "1000PEPE": -200_000 };
  const { orders } = exchange({ positions: start });
  stubStore();
  await rb.rebalanceAccount(ID, { due: true, bookResult: book({ mode: "flatten" }) });
  restore();
  assert.ok(orders.every((o) => o.reduceOnly));
  const end = applyOrders(start, orders);
  for (const coin of Object.keys(start)) assert.equal(end[coin], 0, `${coin} is closed`);
});

test("a book coin BingX does not list is skipped with an error line; the rest trade at their own weights", async () => {
  const lines = [];
  const restore = silence();
  console.error = (line) => lines.push(line);
  const { orders } = exchange();
  const { marks, activity } = stubStore();
  const result = await rb.rebalanceAccount(ID, { due: true, bookResult: book({ weights: { NOTLISTED: 0.09, BTC: -0.09, VVV: 0.09 } }) });
  restore();
  assert.deepEqual(result.errors, []);
  assert.ok(lines.some((line) => /NOTLISTED skipped, BingX does not list NOTLISTED-USDT/.test(line)));
  assert.ok(activity.some((event) => event.kind === "skip" && event.symbol === "NOTLISTED-USDT"));
  assert.match(marks.at(-1).lastError, /NOTLISTED skipped: not listed on BingX/);
  assert.equal(orders.length, 2);
  const end = applyOrders({}, orders);
  assert.ok(Math.abs(end.BTC * PRICES.BTC + 900) < 1e-6, "not renormalized: still 9% of equity");
  assert.ok(Math.abs(end.VVV * PRICES.VVV - 900) < 0.01);
});

test("only the bot's own coins are traded: a user's manual position is untouched, earlier book and old-universe coins are closed", async () => {
  const restore = silence();
  // WIF: the user's own (never traded by the bot). CASHCAT: traded from an earlier engine book, not in today's.
  // DOGE: one of the old 16 coins. BTC: in today's book.
  const start = { WIF: 50, CASHCAT: 90_000, DOGE: 1000, BTC: -0.01 };
  const { orders } = exchange({ positions: start });
  stubStore({ traded: ["CASHCAT", "BTC"] });
  const result = await rb.rebalanceAccount(ID, { due: true, bookResult: book({ weights: { BTC: -0.09 } }) });
  restore();
  assert.deepEqual(result.errors, []);
  assert.ok(!orders.some((o) => o.symbol === "WIF-USDT"), "the user's WIF position is never touched");
  const end = applyOrders(start, orders);
  assert.equal(end.WIF, 50);
  assert.equal(end.CASHCAT, 0, "a coin from an earlier engine book that left the book is closed");
  assert.equal(end.DOGE, 0, "an old-universe position is closed");
  assert.equal(end.BTC, -0.01, "the book coin is already at target");
});

test("the drawdown stop and disconnect close only the bot's own coins", async () => {
  const start = { WIF: 50, CASHCAT: 90_000, ETH: 0.5 };
  const { orders } = exchange({ positions: start });
  stubStore({ traded: ["CASHCAT"] });
  const client = new (require("./bingx").BingXClient)("FAKEKEYFAKEKEYFAKE", "FAKESECRETFAKESECRET");
  const errors = await rb.closeBook(client, ID, "exit");
  assert.deepEqual(errors, []);
  assert.ok(orders.every((o) => o.reduceOnly));
  const end = applyOrders(start, orders);
  assert.deepEqual(end, { WIF: 50, CASHCAT: 0, ETH: 0 }, "WIF is the user's and stays");

  // The drawdown stop inside a run: equity 10,000 against a 50,000 peak.
  const halted = exchange({ positions: start });
  const { marks } = stubStore({ traded: ["CASHCAT"] });
  store.claimRun = async (id) => ({ id, book: "flywheel", api_key: "K", peak_equity: 50_000, last_rebalance_day: null, last_book_date: null, halted: false, paused_reason: null });
  const restore = silence();
  const result = await rb.rebalanceAccount(ID, { due: true, bookResult: book() });
  restore();
  assert.equal(result.halted, true);
  assert.equal(marks.at(-1).halted, true);
  assert.equal(applyOrders(start, halted.orders).WIF, 50, "the drawdown stop leaves the user's coin alone");
});
