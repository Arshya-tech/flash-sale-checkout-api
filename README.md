# Flash-Sale Checkout API

Atomic cart reservations and sliding-window rate limiting for limited-stock drops.

**Live demo:** [flash-sale-checkout-api.onrender.com/graphql](https://flash-sale-checkout-api.onrender.com/graphql) 

During a flash drop, thousands of shoppers and bots hit a handful of units at once. This service handles that with:

- **Zero overselling:** inventory is held atomically for a configurable TTL (default 60s).
- **Bot protection:** `reserveItem` allows 3 attempts per 10 seconds per `userId` and per IP.
- **Self-healing stock:** abandoned carts release their units through lazy expiration plus a background sweeper.
- **Redis-ready:** storage sits behind small async interfaces. Locally it runs on an in-memory store that mimics Redis TTL and sorted-set behavior, so there is nothing to install.

## Architecture

                  ┌─────────────────────────┐
                  │          Client         │
                  └────────────┬────────────┘
                               │ GraphQL over HTTP
                               ▼
                  ┌─────────────────────────┐
                  │       GraphQL Yoga      │
                  │       (resolvers)       │
                  └──────┬───────────┬──────┘
                         │           │  completeCheckout,
             reserveItem │           │  releaseReservation,
                         │           │  productStatus
                         ▼           │
                ┌─────────────────┐  │
                │   Rate limiter  │  │
                │   userId + IP   │  │
                │ 3 attempts / 10s│  │
                └────────┬────────┘  │
                         │           │
                         ▼           ▼
                ┌─────────────────────────────┐
                │      Reservation store      │
                │      atomic holds + TTL     │
                └─────────────────────────────┘
                               ▲
                               │
              ┌────────────────┴────────────────┐
              │          Stock recovery         │
              │  lazy expiry (every read/write) │
              │  background sweeper (every 1s)  │
              └─────────────────────────────────┘

## Tech stack
 
- **Language & runtime:** TypeScript, Node.js 18.17+
- **API:** GraphQL with GraphQL Yoga (GraphiQL playground included)
- **Storage:** in-memory store mimicking Redis TTL and sorted-set semantics, behind async interfaces
- **Tooling:** tsx (dev), `tsc` (build and typecheck)
- **Hosting:** Render

## Quick start

```bash
npm install
npm start            # GraphiQL playground at http://localhost:4000/graphql
npm run load-test    # self-contained concurrency + rate-limit + TTL scenario
```

Requires Node 18.17+.

## API

```graphql
type Query {
  productStatus(id: ID!): ProductStatus!   # total / reserved / available + live holds with remaining TTL
}
type Mutation {
  reserveItem(productId: ID!, userId: String!, quantity: Int!): Reservation!   # rate limited
  completeCheckout(reservationToken: String!): CheckoutReceipt!                # permanently deducts stock
  releaseReservation(reservationToken: String!): ReleaseReceipt!               # returns stock immediately
}
```

`availableStock = totalStock - reservedStock`. Only `completeCheckout` reduces `totalStock`. Seeded products: `sneaker-001` (5 units) and `hoodie-002` (50 units).

## How it works

**Atomic reservations.** `reserve()` checks availability and writes the hold in one synchronous block with no `await` in between. Node's event loop cannot interleave two requests inside it, so 20 concurrent callers for 5 units produce exactly 5 winners. Reserved quantity is tracked incrementally, so reads are O(1).

**Expiration.** Every read or write first releases that product's expired holds (lazy expiration), so counters are never stale. A background sweeper also runs every second to bound memory. Because the TTL is one constant, reservations are already ordered by expiry, so expiring is "pop from the front until a live hold is found".

**Rate limiting.** A sliding-window log gives an exact "3 per rolling 10 seconds" and an exact `retryAfterSeconds`, without the boundary bursts of a fixed window. Each attempt counts against both the `userId` and IP buckets, all-or-nothing. Rejected attempts are not recorded, so a bot cannot extend its own penalty. The limiter runs before the resolver, so blocked requests never reach the inventory lock.


## Error contract

Errors return HTTP 200 with a GraphQL `errors` array. Clients switch on `extensions.code`.

| `extensions.code` | Raised by | Extra extensions |
|---|---|---|
| `RATE_LIMITED` | `reserveItem` | `retryAfterSeconds`, `limit`, `windowSeconds` |
| `INSUFFICIENT_STOCK` | `reserveItem` | `requested`, `available` |
| `RESERVATION_EXPIRED` | `completeCheckout`, `releaseReservation` | `expiredAt` |
| `RESERVATION_NOT_FOUND` | `completeCheckout`, `releaseReservation` | none |
| `PRODUCT_NOT_FOUND` | all product operations | `productId` |
| `BAD_USER_INPUT` | `reserveItem` | `maxQuantityPerReservation` |

```json
{
  "errors": [{
    "message": "Too many attempts. Retry in 10s.",
    "extensions": { "code": "RATE_LIMITED", "retryAfterSeconds": 10, "limit": 3, "windowSeconds": 10 }
  }]
}
```

## Moving to Redis

Atomicity here comes from Node's single thread, so it holds for one process. For multiple instances, swap in Redis implementations of the two storage interfaces: reserve becomes one Lua script (expire due holds, check stock, record the hold), and the rate limiter becomes a ZSET per key.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `4000` | HTTP port |
| `RESERVATION_TTL_SECONDS` | `60` | Hold duration |
| `SWEEP_INTERVAL_MS` | `1000` | Sweeper cadence |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_SECONDS` | `3` / `10` | Attempts per window |
| `TRUST_PROXY` | `true` | Trust `X-Forwarded-For` |
