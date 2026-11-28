/**
 * The daily book from the Xade engine (agent-station `GET /v1/bots/book`). The bot no longer computes its own
 * book: every account trades the engine's weights, sized to its own equity.
 *
 * Auth is the same BOT_TOKEN this service accepts from Xade on its own routes.
 */

const MODES = new Set(["trade", "hold", "reduce_only", "flatten"]);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const FETCH_TIMEOUT_MS = 10_000;

function baseUrl() {
  return (process.env.XADE_API_URL || "https://api.xade.xyz").replace(/\/+$/, "");
}

/** Checks the body is a book the bot can trade. Returns a reason when it is not. */
function bookProblem(body) {
  if (!body || typeof body !== "object") return "the book is not an object";
  if (typeof body.version !== "string" || !body.version) return "the book has no version";
  if (typeof body.tradeDate !== "string" || !DAY.test(body.tradeDate)) return "the book has no tradeDate";
  if (!MODES.has(body.mode)) return `the book has an unknown mode ${JSON.stringify(body.mode)}`;
  if (!body.weights || typeof body.weights !== "object" || Array.isArray(body.weights)) return "the book has no weights";
  for (const [coin, weight] of Object.entries(body.weights)) {
    if (!coin || typeof weight !== "number" || !Number.isFinite(weight)) return `the book has a bad weight for ${coin}`;
  }
  return null;
}

/**
 * Fetch the book once. Never throws. Returns { ok: true, book } or { ok: false, reason } where reason is a
 * short readable line: a refused token, no book yet, an unusable book, or a network failure.
 */
async function fetchBook({ fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const token = process.env.BOT_TOKEN || "";
  if (!token) return { ok: false, reason: "BOT_TOKEN is not set, so the engine book cannot be fetched" };
  let response;
  try {
    response = await fetchImpl(`${baseUrl()}/v1/bots/book`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, reason: `engine book request failed: ${error.name === "TimeoutError" ? "timed out" : error.message}` };
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (response.status !== 200) {
    const code = body && typeof body === "object" ? body.code || body.error || "" : "";
    return { ok: false, reason: `engine book answered ${response.status}${code ? ` ${code}` : ""}` };
  }
  const problem = bookProblem(body);
  if (problem) return { ok: false, reason: `engine book unusable: ${problem}` };
  return {
    ok: true,
    book: {
      version: body.version,
      decisionDate: body.decisionDate ?? null,
      tradeDate: body.tradeDate,
      mode: body.mode,
      weights: { ...body.weights },
      receivedAt: body.receivedAt ?? null,
    },
  };
}

/**
 * The book to trade today, or why there is none. A book for another day is "not ready yet": the engine
 * publishes day D's book around 00:15 UTC on D, so the 15-minute loop simply tries again.
 */
function bookFor(result, today) {
  if (!result || !result.ok) return { ready: false, reason: result?.reason || "no engine book" };
  if (result.book.tradeDate !== today) {
    return { ready: false, notYet: true, reason: `engine book is for ${result.book.tradeDate}, not ${today}; not ready yet` };
  }
  return { ready: true, book: result.book };
}

/** The key an account records once it has traded a book: the engine's decision day (one book per day). */
const bookKey = (book) => book.decisionDate || book.tradeDate;

module.exports = { fetchBook, bookFor, bookProblem, bookKey, baseUrl, MODES };
