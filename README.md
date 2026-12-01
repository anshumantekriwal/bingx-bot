# bingx-bot

Runs the Xade engine's daily book (Flywheel HighIQ Algo on xade.xyz; the `brake-market` strategy since 2026-11-26) on users' own BingX perpetual futures accounts. One service trades many accounts: each user connects their own BingX API key, the money never leaves their BingX account, and once a day the bot moves each account to the same book, sized to its equity.

## The book

The bot does not compute a book. Each 15-minute pass fetches it once from the Xade server, `GET $XADE_API_URL/v1/bots/book` (default `https://api.xade.xyz`), with `Authorization: Bearer $BOT_TOKEN`, a 10 second timeout. The body has `version`, `decisionDate`, `tradeDate`, `mode` and `weights` (signed share of equity per coin, Lighter's coin names). Day D's book appears around 00:15 UTC on D.

- Traded only when `tradeDate` is today (UTC). Any other day, a 401/404/503, a malformed body or a network error: nothing is traded, the day stays open and the next pass retries.
- An account is due until it has traded the current book (`last_book_date` = the book's `decisionDate`), so a new book is traded even on a day the account already ran.
- `mode`: `trade` moves to the weights; `hold` places nothing but marks the book done; `reduce_only` only shrinks positions toward their targets (never opens, grows or flips); `flatten` closes everything.
- A coin trades as `${coin}-USDT` (`1000PEPE` is BingX's `1000PEPE-USDT`), sized by that contract's own last price. A coin BingX does not list is skipped and logged; the other weights are not renormalized.
- `book.js` (the old Momentum Rider rules) is kept for its tests and the drawdown rule; the daily run no longer uses `targetWeights`.

Modelled on [shark-bot](https://github.com/harshalmadnani/shark-bot), with BingX in place of Shark Exchange and these changes:

- **Only the bot's own coins are traded**: the old 16-coin universe, every coin the bot has a successful order for on the account (its activity records), and the current book's coins. A position in any of those that the book no longer holds is closed. Every other position is the user's and is left alone (shark-bot closes them).
- **Disconnect does not close anything** unless asked: `DELETE /accounts/:id?close=true`.
- **Reductions first, reduce-only**, then increases. A side flip is a close then an open.
- **Every order has a `clientOrderId`** (account, day, coin, step). A lost reply is looked up, not resent.
- **Leverage capped** at `MAX_LEVERAGE` (10). A book that needs more is scaled down evenly, which is a departure from the backtest on those days and is recorded in `lastError`.
- **A failing day is retried 3 times**, not every 15 minutes until midnight.
- **Key problems pause the account** with a message for the user (revoked key, missing permission, IP not whitelisted).
- **The 75% drawdown stop** closes the bot's own coins and halts the account. It runs before the book is traded, so it works without one.

## Files

| File | |
|---|---|
| `server.js` | HTTP API for the Xade frontend, behind `BOT_TOKEN`; the 15-minute loop |
| `rebalance.js` | the daily run per account |
| `plan.js` | pure planner: positions + target book → orders (tested) |
| `engine.js` | fetches and checks the Xade engine's daily book |
| `book.js` | old Momentum Rider rules (no longer traded) and the drawdown rule |
| `bingx.js` | BingX client: HMAC-SHA256 over sorted parameters, `X-BX-APIKEY`; errors are `code != 0` |
| `store.js` | Postgres; API secrets sealed with AES-256-GCM |
| `portfolio.js` | balance, positions, recent fills |
| `flows.js` | transfers into and out of the perpetual account, so P&L leaves them out |

## API (all but `/health` need `Authorization: Bearer $BOT_TOKEN`)

- `POST /accounts` `{ ownerId, apiKey, apiSecret }`: checks the key, at least `MIN_EQUITY_USDT`, one-way mode; saves it and starts a first rebalance.
- `GET /accounts/:id`: status and the book's positions.
- `GET /accounts/:id/portfolio`: balance, all positions (`inBook` for the bot's own coins), recent fills.
- `DELETE /accounts/:id[?close=true]`
- `GET /prices?symbols=BTCUSDT,ETHUSDT`
- `GET /admin/overview`: every account's `startEquity`, `aum` (equity at its last run), `volume`, live `unrealized` and `pnl`, plus `deposits`, `withdrawals`, `netDeposits`, `flowsSyncedAt` and `flowsComplete`; totals at the top level.

## Deposits and withdrawals are not P&L

`pnl = aum - startEquity - (deposits - withdrawals)`. After each daily run (and after a drawdown halt), still holding the run lease, the bot reads the account's fund flow from BingX (`GET /openApi/swap/v2/user/income`, `incomeType` `TRANSFER` and `TRIAL_FUND`, 7-day windows, at most 4 calls a second) and stores each record once in `account_flows`. Realized P&L, funding, trading fees, liquidation and ADL rows are never read as transfers. The first sync starts a day before the account was connected; later ones start a few hours before the last. A failed sync is logged and retried on the next run; it never stops trading.

Only transfers after the start-equity reading and no later than the equity reading `aum` comes from are counted. An account never synced keeps `pnl = aum - startEquity` with `flowsSyncedAt: null`. BingX keeps only the last 3 months of fund flow: an account connected before that gets `flowsComplete: false`, because earlier transfers can no longer be read.

## Run and test

```
npm ci
npm test
cp .env.example .env   # fill it in
npm start
```

`BINGX_HOST=open-api-vst.bingx.com` is BingX's demo exchange; use it until the bot has traded demo accounts cleanly for a few days. BingX may be unreachable from some Indian networks: use a VPN locally. The deployed service runs in Frankfurt.

## For users

Use a BingX account (or sub-account) dedicated to the bot. Create an API key with perpetual futures trading enabled, withdrawals disabled, and restricted to the service's outbound IP addresses (Render dashboard → service → Connect → Outbound).
