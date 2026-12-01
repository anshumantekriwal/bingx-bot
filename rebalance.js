const { UNIVERSE, shouldHalt } = require("./book");
const { BingXClient, publicGet, bingxError, symbolOf, coinOf } = require("./bingx");
const { planOrders, leverageFor, grossOf, NOT_LISTED, NO_PRICE } = require("./plan");
const { fetchBook, bookFor, bookKey } = require("./engine");
const store = require("./store");
const { syncAccountFlows } = require("./flows");

/** Leverage the bot will set on any coin. The book is scaled down to fit under it. */
const MAX_LEVERAGE = Number(process.env.MAX_LEVERAGE) || 10;
/** A failing day is retried this many times, then left until tomorrow. */
const MAX_ATTEMPTS_PER_DAY = 3;

const running = new Set();
const attempts = new Map();

const utcDay = (date = new Date()) => date.toISOString().slice(0, 10);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function track(row, fields) {
  return store.recordActivity({
    book: row?.book || "flywheel",
    accountId: row?.id || fields.accountId || null,
    ownerId: row?.owner_id || null,
    ...fields,
  });
}

/** Key problems pause the account instead of retrying: the user has to fix them on BingX. */
function isKeyProblem(message) {
  return /signature|api ?key|apikey|permission|whitelist|ip |not allowed|unauthori|forbidden|invalid key/i.test(message || "");
}

/** USDT-margined perpetuals only: BTC-USDT is coin BTC. USDC and other quote currencies are not traded. */
const isUsdtSymbol = (symbol) => /^[A-Z0-9]+-USDT$/.test(String(symbol || ""));

/**
 * Every open USDT perpetual on BingX, keyed by coin. A book coin trades on `${coin}-USDT` (Lighter's
 * 1000PEPE is BingX's 1000PEPE-USDT); a coin missing here is not listed and is skipped.
 */
async function contracts() {
  const response = await publicGet("/openApi/swap/v2/quote/contracts");
  const error = bingxError(response);
  if (error) throw new Error(error);
  const out = {};
  for (const row of response.body.data || []) {
    if (!isUsdtSymbol(row.symbol)) continue;
    const coin = coinOf(row.symbol);
    if (Number(row.status) !== 1 || row.apiStateOpen === false || row.apiStateOpen === "false") continue;
    out[coin] = {
      precision: Number(row.quantityPrecision) || 0,
      minQty: Number(row.tradeMinQuantity) || 0,
      minUsdt: Number(row.tradeMinUSDT) || 0,
    };
  }
  return out;
}

/**
 * Last price per coin for every USDT perpetual, from one ticker call. Sizing uses the price of the very
 * symbol that is traded, so a 1000-coin contract (1000PEPE-USDT) is sized in its own units.
 */
async function lastPrices() {
  const response = await publicGet("/openApi/swap/v1/ticker/price");
  const error = bingxError(response);
  if (error) throw new Error(`prices: ${error}`);
  const out = {};
  for (const row of Array.isArray(response.body.data) ? response.body.data : []) {
    if (!isUsdtSymbol(row.symbol)) continue;
    const price = Number(row.price);
    if (price > 0) out[coinOf(row.symbol)] = price;
  }
  return out;
}

async function equityOf(client) {
  const response = await client.get("/openApi/swap/v3/user/balance");
  const error = bingxError(response);
  if (error) throw new Error(error);
  const rows = Array.isArray(response.body.data) ? response.body.data : [response.body.data];
  const usdt = rows.find((row) => row && row.asset === "USDT") || rows[0];
  const equity = Number(usdt && (usdt.equity ?? usdt.balance));
  if (!Number.isFinite(equity)) throw new Error("BingX did not report a USDT balance");
  return equity;
}

/**
 * The coins the bot treats as its own on an account: the old 16-coin universe, every coin it has a
 * successful order for there, and the current book's coins. A position in any other coin was opened by the
 * user: it is never read into a plan, never closed and never counted.
 */
async function managedCoins(accountId, bookCoins = []) {
  return new Set([...UNIVERSE, ...(await store.tradedCoins(accountId)), ...bookCoins]);
}

/** Signed quantity per coin, for the bot's own coins only (`coins`). Other positions are the user's and are not read here. */
async function bookPositions(client, coins = new Set(UNIVERSE)) {
  const response = await client.get("/openApi/swap/v2/user/positions");
  const error = bingxError(response);
  if (error) throw new Error(error);
  const qty = new Map();
  for (const position of response.body.data || []) {
    if (!isUsdtSymbol(position.symbol)) continue;
    const coin = coinOf(position.symbol);
    if (!coins.has(coin)) continue;
    const amount = Number(position.positionAmt) || 0;
    const side = String(position.positionSide || "").toUpperCase();
    const signed = side === "SHORT" ? -Math.abs(amount) : side === "LONG" ? Math.abs(amount) : amount;
    qty.set(coin, (qty.get(coin) || 0) + signed);
  }
  return qty;
}

/** The bot trades one-way (one position per coin). Returns a message when the account cannot be switched. */
async function ensureOneWay(client) {
  const current = await client.get("/openApi/swap/v1/positionSide/dual");
  const error = bingxError(current);
  if (error) return error;
  const dual = String(current.body.data && current.body.data.dualSidePosition) === "true";
  if (!dual) return null;
  const switched = await client.post("/openApi/swap/v1/positionSide/dual", { dualSidePosition: "false" });
  const switchError = bingxError(switched);
  return switchError
    ? "Set BingX perpetual futures to one-way position mode (close open positions first), then reconnect."
    : null;
}

async function prepareSymbol(client, coin, leverage) {
  const symbol = symbolOf(coin);
  const margin = await client.post("/openApi/swap/v2/trade/marginType", { symbol, marginType: "CROSSED" });
  const marginError = bingxError(margin);
  if (marginError && !/no need|same|already/i.test(marginError)) return `${coin} margin: ${marginError}`;
  const lev = await client.post("/openApi/swap/v2/trade/leverage", { symbol, side: "BOTH", leverage });
  const levError = bingxError(lev);
  return levError ? `${coin} leverage: ${levError}` : null;
}

/**
 * An id per account, day, coin and step, so a retried request can be matched instead of doubled. Within
 * BingX's 40 characters; a long coin name is shortened, never the step, so two steps never share an id.
 */
function orderId(accountId, day, coin, step, prefix = "fw") {
  const head = `${prefix}${accountId.replace(/-/g, "").slice(0, 8)}${day.replace(/-/g, "")}`;
  const tail = String(step);
  return `${head}${coin.slice(0, Math.max(0, 40 - head.length - tail.length))}${tail}`.toLowerCase().slice(0, 40);
}

async function place(client, order, clientOrderId) {
  const symbol = symbolOf(order.coin);
  const params = {
    symbol,
    side: order.side,
    positionSide: "BOTH",
    type: "MARKET",
    quantity: order.quantity,
    clientOrderId,
  };
  if (order.reduceOnly) params.reduceOnly = "true";
  let response;
  try {
    response = await client.post("/openApi/swap/v2/trade/order", params);
  } catch (networkError) {
    // The reply was lost: ask whether BingX took the order before deciding it failed.
    const lookup = await client.get("/openApi/swap/v2/trade/order", { symbol, clientOrderId }).catch(() => null);
    if (lookup && !bingxError(lookup)) return lookup.body.data;
    throw new Error(`${order.coin}: ${networkError.message}`);
  }
  const error = bingxError(response);
  if (error) throw new Error(`${order.coin}: ${error}`);
  return response.body.data;
}

/** Says the order may go out: false once another copy of the bot has taken over the account. */
const LEASE_LOST = "Lost the run lease to another copy of the bot; stopped before the remaining orders";

/**
 * Close the bot's own coins only (`coins`, default: `managedCoins`), reduce-only. Used by the drawdown stop
 * and on disconnect. `renew` is called before every order; when it returns false the close stops.
 */
async function closeBook(client, accountId, label, { renew, coins } = {}) {
  const positions = await bookPositions(client, coins || (await managedCoins(accountId)));
  const info = await contracts();
  const prices = Object.fromEntries([...positions.keys()].map((coin) => [coin, 1]));
  const { orders } = planOrders({ weights: {}, equity: 1, prices, positions, contracts: info, band: 0 });
  const errors = [];
  for (const [index, order] of orders.entries()) {
    if (renew && !(await renew())) {
      errors.push(LEASE_LOST);
      break;
    }
    const fields = {
      kind: "order",
      symbol: symbolOf(order.coin),
      side: order.side,
      quantity: order.quantity,
      detail: label,
    };
    try {
      await place(client, order, orderId(accountId, `${label}${Date.now() % 100000}`, order.coin, index));
      await track({ id: accountId, book: "flywheel" }, { ...fields, ok: true });
    } catch (error) {
      errors.push(error.message);
      await track({ id: accountId, book: "flywheel" }, { ...fields, ok: false, detail: error.message });
    }
    await sleep(120);
  }
  return errors;
}

/** Fit the book under the leverage cap: scale every weight by the same factor, keeping its shape. */
function fitToLeverage(weights, cap) {
  const gross = grossOf(weights);
  const limit = cap * 0.8;
  if (gross <= limit || gross === 0) return { weights, scale: 1 };
  const scale = limit / gross;
  return { weights: Object.fromEntries(Object.entries(weights).map(([coin, w]) => [coin, w * scale])), scale };
}

/** Target weights for a book mode: `flatten` targets 0 everywhere, the other modes the book's weights. */
function weightsForMode(book) {
  return book.mode === "flatten" ? {} : book.weights;
}

/**
 * One daily run for one account. `options.due` marks a run from the 15-minute loop: it is skipped when
 * another copy of the bot already finished the account today. `options.bookResult` is the engine book the
 * loop fetched once for the pass (from `fetchBook`); without it the run fetches the book itself.
 */
async function rebalanceAccount(id, options = {}) {
  if (running.has(id)) {
    await store.recordActivity({ accountId: id, book: "flywheel", kind: "skip", ok: false, detail: "already running" });
    return { skipped: true };
  }
  running.add(id);
  const today = utcDay();
  let row = null;
  let leased = false;
  try {
    // The lease comes first: without it this copy sends nothing to BingX for the account.
    row = await store.claimRun(id);
    if (!row) {
      const existing = await store.getAccount(id);
      if (!existing) {
        await track({ id }, { kind: "skip", ok: false, detail: "missing" });
        return { skipped: true };
      }
      await track(existing, { kind: "skip", ok: false, detail: "running elsewhere" });
      return { skipped: true, locked: true };
    }
    leased = true;
    // The engine's book for today. Without one nothing is traded and the day stays open, so the loop retries.
    const pick = bookFor(options.bookResult || (await fetchBook()), today);
    const key = pick.ready ? bookKey(pick.book) : null;
    // The due list was read before this lease was taken; another copy may have finished the account since.
    // With a book, done means this book was traded; without one, that the account already ran today.
    if (options.due && (pick.ready ? row.last_book_date === key : row.last_rebalance_day === today)) {
      return { skipped: true, done: true };
    }
    if (row.halted || row.paused_reason) {
      await track(row, { kind: "skip", ok: false, detail: row.halted ? "halted" : row.paused_reason });
      return { skipped: true };
    }
    const renew = () => store.renewRun(id);
    // Read once for the run: the plan and the drawdown stop only touch these coins.
    const coins = await managedCoins(id, pick.ready ? Object.keys(pick.book.weights) : []);
    await track(row, { kind: "rebalance", ok: true, detail: "started" });
    const client = new BingXClient(row.api_key, await store.secretOf(row));

    const equity = await equityOf(client);
    const peak = row.peak_equity == null ? equity : Math.max(row.peak_equity, equity);

    if (shouldHalt(equity, peak)) {
      const errors = await closeBook(client, id, "halt", { renew, coins });
      if (errors.includes(LEASE_LOST)) {
        await track(row, { kind: "halt", equity, ok: false, detail: LEASE_LOST });
        return { skipped: true, leaseLost: true };
      }
      await store.markRun(id, {
        peakEquity: peak,
        lastRebalanceDay: today,
        halted: true,
        lastError: errors.length ? `Stopped at the 75% drawdown; some closes failed: ${errors.join("; ")}` : "Stopped at the 75% drawdown.",
      });
      await track(row, { kind: "halt", equity, ok: errors.length === 0, detail: errors.length ? errors.join("; ") : "75% drawdown" });
      await syncAccountFlows(row, client);
      return { halted: true, equity };
    }

    const modeProblem = await ensureOneWay(client);
    if (modeProblem) {
      await store.markRun(id, { peakEquity: peak, lastRebalanceDay: row.last_rebalance_day, halted: false, lastError: modeProblem, pausedReason: modeProblem });
      await track(row, { kind: "error", equity, ok: false, detail: modeProblem });
      return { paused: modeProblem };
    }

    if (!pick.ready) {
      if (!options.bookResult) console.error(`rebalance ${id.slice(0, 8)}: nothing traded, ${pick.reason}`);
      if (!pick.notYet) {
        await store.markRun(id, { peakEquity: peak, lastRebalanceDay: row.last_rebalance_day, halted: false, lastError: `Nothing traded: ${pick.reason}` });
      }
      await track(row, { kind: "skip", equity, ok: false, detail: `nothing traded: ${pick.reason}` });
      return { skipped: true, noBook: pick.reason };
    }
    const book = pick.book;

    if (book.mode === "hold") {
      await store.markRun(id, { peakEquity: peak, lastRebalanceDay: today, lastBookDate: key, halted: false, lastError: null });
      console.log(`rebalance ${id.slice(0, 8)} hold (${book.version} ${book.tradeDate}): no orders`);
      await track(row, { kind: "rebalance", equity, ok: true, detail: `hold: the ${book.version} book for ${book.tradeDate} says hold, no orders` });
      await syncAccountFlows(row, client);
      return { date: book.tradeDate, mode: book.mode, weights: {}, equity, orders: 0, errors: [], skipped: [] };
    }

    const [info, prices, positions] = await Promise.all([contracts(), lastPrices(), bookPositions(client, coins)]);
    const { weights, scale } = fitToLeverage(weightsForMode(book), MAX_LEVERAGE);
    const { orders, skipped } = planOrders({ weights, equity, prices, positions, contracts: info, reduceOnly: book.mode === "reduce_only" });

    const errors = [];
    for (const skip of skipped) {
      if (skip.reason === NOT_LISTED) console.error(`rebalance ${id.slice(0, 8)}: ${skip.coin} skipped, BingX does not list ${symbolOf(skip.coin)}`);
      if (skip.reason === NO_PRICE) errors.push(`${skip.coin}: no price from BingX`);
    }
    const leverage = leverageFor(grossOf(weights), MAX_LEVERAGE);
    const prepared = new Set();
    for (const skip of skipped) {
      await track(row, { kind: "skip", symbol: symbolOf(skip.coin), equity, ok: false, detail: skip.reason });
    }
    for (const [index, order] of orders.entries()) {
      // A run slower than the lease must not keep trading once another copy could have taken the account.
      if (!(await renew())) {
        console.error(`rebalance ${id.slice(0, 8)}: ${LEASE_LOST}`);
        await track(row, { kind: "error", equity, ok: false, detail: LEASE_LOST });
        return { skipped: true, leaseLost: true, placed: index };
      }
      const price = prices[order.coin];
      const fields = {
        kind: "order",
        symbol: symbolOf(order.coin),
        side: order.side,
        quantity: order.quantity,
        price,
        notionalUsd: price > 0 ? order.quantity * price : null,
        equity,
      };
      try {
        if (!order.reduceOnly && !prepared.has(order.coin)) {
          const problem = await prepareSymbol(client, order.coin, leverage);
          prepared.add(order.coin);
          if (problem) {
            errors.push(problem);
            await track(row, { ...fields, ok: false, detail: problem });
            continue;
          }
        }
        // "fe" ids (engine book, trade day) never collide with the old rules' "fw" ids from earlier the same day.
        await place(client, order, orderId(id, book.tradeDate, order.coin, index, "fe"));
        await track(row, { ...fields, ok: true, detail: order.reduceOnly ? "reduce" : "open" });
      } catch (error) {
        errors.push(error.message);
        await track(row, { ...fields, ok: false, detail: error.message });
      }
      await sleep(120);
    }

    const keyProblem = errors.find(isKeyProblem);
    const tries = (attempts.get(`${id}:${key}`) || 0) + 1;
    attempts.set(`${id}:${key}`, tries);
    const done = errors.length === 0 || tries >= MAX_ATTEMPTS_PER_DAY;
    const notes = [...errors, ...skipped.map((s) => `${s.coin} skipped: ${s.reason}`)];
    if (scale < 1) notes.push(`book scaled to ${(scale * 100).toFixed(0)}% to stay within ${MAX_LEVERAGE}x`);
    await store.markRun(id, {
      peakEquity: peak,
      lastRebalanceDay: done ? today : row.last_rebalance_day,
      // Same rule as the day marker: the book counts as traded once the run is clean or out of retries.
      lastBookDate: done ? key : null,
      halted: false,
      lastError: notes.length ? notes.join("; ") : null,
      pausedReason: keyProblem ? `BingX refused the API key: ${keyProblem}. Check the key, its permissions and its IP whitelist, then reconnect.` : null,
    });
    const summary = `${book.version} ${book.tradeDate} mode=${book.mode} orders=${orders.length} errors=${errors.length} skipped=${skipped.length} scale=${scale.toFixed(2)}`;
    console.log(`rebalance ${id.slice(0, 8)} ${summary}`);
    await track(row, {
      kind: "rebalance",
      equity,
      ok: errors.length === 0,
      detail: `finished ${summary}`,
    });
    // After the day's orders, still under the lease: read-only on BingX, and it never throws.
    await syncAccountFlows(row, client);
    return { date: book.tradeDate, mode: book.mode, weights, equity, orders: orders.length, errors, skipped };
  } catch (error) {
    const message = error.message || String(error);
    await store
      .markRun(id, {
        peakEquity: row?.peak_equity ?? null,
        lastRebalanceDay: row?.last_rebalance_day ?? null,
        halted: false,
        lastError: message,
        pausedReason: isKeyProblem(message) ? `BingX refused the API key: ${message}. Check the key, its permissions and its IP whitelist, then reconnect.` : null,
      })
      .catch(() => {});
    console.error(`rebalance ${id.slice(0, 8)} failed: ${message}`);
    await track(row || { id }, { kind: "error", ok: false, detail: message });
    return { error: message };
  } finally {
    running.delete(id);
    if (leased) await store.releaseRun(id).catch(() => {});
  }
}

/**
 * Disconnect: wait for the account's run lease (a rebalance in progress finishes its orders first), close the
 * book's coins if asked, and delete the account while still holding the lease, so no other copy of the bot
 * can reopen positions in between. Returns { missing }, { disconnected } or { errors } (closes that failed;
 * the account is kept). Throws a 409 error when a rebalance is still running after `waitMs`.
 */
async function disconnectAccount(id, { close = false, waitMs = 25000 } = {}) {
  const deadline = Date.now() + waitMs;
  let row = await store.claimRun(id);
  while (!row && Date.now() < deadline) {
    if (!(await store.getAccount(id))) return { missing: true };
    await sleep(1000);
    row = await store.claimRun(id);
  }
  if (!row) {
    if (!(await store.getAccount(id))) return { missing: true };
    const busy = new Error("A rebalance is running on this account. Try again in a minute.");
    busy.status = 409;
    throw busy;
  }
  try {
    if (close) {
      const client = new BingXClient(row.api_key, await store.secretOf(row));
      const errors = await closeBook(client, row.id, "exit", { renew: () => store.renewRun(id) });
      if (errors.length) {
        await store.releaseRun(id).catch(() => {});
        return { errors, row };
      }
    }
    await store.deleteAccount(id);
    return { disconnected: true, row };
  } catch (error) {
    await store.releaseRun(id).catch(() => {});
    throw error;
  }
}

/**
 * The 15-minute loop: one engine book fetch per pass, shared by every due account. With today's book, an
 * account is due until it has traded that book (its last_book_date), even if it already ran today on the old
 * rules. Without one, the accounts that have not run today are visited (drawdown stop, error recorded).
 */
async function runDue({ fetch: fetchOnce = fetchBook } = {}) {
  const today = utcDay();
  const accounts = await store.listTradable();
  if (!accounts.length) return;
  const bookResult = await fetchOnce();
  const pick = bookFor(bookResult, today);
  const key = pick.ready ? bookKey(pick.book) : null;
  const due = accounts.filter((account) => (pick.ready ? account.last_book_date !== key : account.last_rebalance_day !== today));
  if (!due.length) return;
  console.log(
    pick.ready
      ? `rebalance due ${due.length}: ${pick.book.version} book for ${pick.book.tradeDate}, mode ${pick.book.mode}`
      : `rebalance due ${due.length}: nothing traded this pass, ${pick.reason}; retrying in 15 minutes`
  );
  for (const account of due) await rebalanceAccount(account.id, { due: true, bookResult });
}

const isRunning = (id) => running.has(id);

module.exports = { rebalanceAccount, disconnectAccount, runDue, isRunning, closeBook, equityOf, bookPositions, managedCoins, ensureOneWay, contracts, lastPrices, fitToLeverage, weightsForMode, utcDay, orderId, LEASE_LOST };
