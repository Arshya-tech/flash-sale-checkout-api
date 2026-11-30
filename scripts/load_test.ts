/**
 * Flash-drop load test.
 *
 * Boots the API in-process (random free port, 5s TTL, fresh stock) and drives it
 * over real HTTP, so every run starts from a clean state:
 *
 *   Phase 1  20 users race for 5 sneakers            -> zero overselling
 *   Phase 2  1 bot fires 6 requests in a burst       -> 3 pass, 3 RATE_LIMITED
 *   Phase 3  complete / release / TTL expiry / retry -> stock recovers automatically
 */
import { startServer } from '../src/index';

const TTL_SECONDS = 5;
const SWEEP_INTERVAL_MS = 500;
const PRODUCT_ID = 'sneaker-001';
const STOCK = 5;

/* ----------------------------- tiny GraphQL client ----------------------------- */

interface GqlError {
  message: string;
  extensions?: { code?: string; retryAfterSeconds?: number; [key: string]: unknown };
}
interface GqlResponse<T> {
  data?: T | null;
  errors?: GqlError[];
}

let endpoint = '';

async function gql<T = any>(
  query: string,
  variables: Record<string, unknown> = {},
  clientIp?: string,
): Promise<GqlResponse<T>> {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      // Simulates distinct shoppers behind a trusted proxy.
      ...(clientIp ? { 'x-forwarded-for': clientIp } : {}),
    },
    body: JSON.stringify({ query, variables }),
  });
  return (await res.json()) as GqlResponse<T>;
}

const RESERVE = /* GraphQL */ `
  mutation Reserve($productId: ID!, $userId: String!, $quantity: Int!) {
    reserveItem(productId: $productId, userId: $userId, quantity: $quantity) {
      reservationToken
      expiresAt
    }
  }
`;
const STATUS = /* GraphQL */ `
  query Status($id: ID!) {
    productStatus(id: $id) {
      totalStock
      reservedStock
      availableStock
      activeReservations { userId quantity remainingTtlSeconds }
    }
  }
`;
const COMPLETE = /* GraphQL */ `
  mutation Complete($token: String!) {
    completeCheckout(reservationToken: $token) { remainingStock }
  }
`;
const RELEASE = /* GraphQL */ `
  mutation Release($token: String!) {
    releaseReservation(reservationToken: $token) { availableStock }
  }
`;

/* ----------------------------- helpers ----------------------------- */

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const errorCode = (r: GqlResponse<unknown>) => r.errors?.[0]?.extensions?.code;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? `  -> ${detail}` : ''}`);
  }
}

async function snapshot() {
  const res = await gql<{ productStatus: any }>(STATUS, { id: PRODUCT_ID });
  return res.data!.productStatus as {
    totalStock: number;
    reservedStock: number;
    availableStock: number;
    activeReservations: unknown[];
  };
}

const fmt = (s: { totalStock: number; reservedStock: number; availableStock: number }) =>
  `total=${s.totalStock} reserved=${s.reservedStock} available=${s.availableStock}`;

/* ----------------------------- scenario ----------------------------- */

async function main(): Promise<void> {
  const app = await startServer({
    port: 0,
    ttlSeconds: TTL_SECONDS,
    sweepIntervalMs: SWEEP_INTERVAL_MS,
    rateLimit: { limit: 3, windowMs: 10_000 },
    trustProxy: true,
    quiet: true,
    products: [{ id: PRODUCT_ID, name: 'Limited Edition Sneaker (Drop #1)', totalStock: STOCK }],
  });
  endpoint = app.url;
  console.log(`\n🚀 In-process API on ${endpoint}`);
  console.log(`   stock=${STOCK}  TTL=${TTL_SECONDS}s  rate limit=3 attempts/10s per userId and IP`);

  try {
    /* ---------- Phase 1: 20 users, 5 sneakers, all at once ---------- */
    console.log('\n━━ Phase 1: 20 shoppers race for 5 sneakers (atomic locking) ━━');
    const users = Array.from({ length: 20 }, (_, i) => `user-${String(i + 1).padStart(2, '0')}`);
    const raced = await Promise.all(
      users.map(async (userId, i) => ({
        userId,
        res: await gql<{ reserveItem: { reservationToken: string } }>(
          RESERVE,
          { productId: PRODUCT_ID, userId, quantity: 1 },
          `203.0.113.${i + 1}`,
        ),
      })),
    );

    const winners: { userId: string; token: string }[] = [];
    let soldOut = 0;
    for (const { userId, res } of raced) {
      if (res.data?.reserveItem) {
        winners.push({ userId, token: res.data.reserveItem.reservationToken });
        console.log(`  ${userId}  🛒 reserved`);
      } else {
        if (errorCode(res) === 'INSUFFICIENT_STOCK') soldOut++;
        console.log(`  ${userId}  ⛔ ${errorCode(res)}`);
      }
    }
    const afterRace = await snapshot();
    console.log(`  → ${winners.length} reserved, ${soldOut} rejected | ${fmt(afterRace)}`);

    check(`exactly ${STOCK} reservations granted`, winners.length === STOCK, `got ${winners.length}`);
    check('the other 15 got INSUFFICIENT_STOCK', soldOut === 15, `got ${soldOut}`);
    check(
      'zero overselling (total=5, reserved=5, available=0)',
      afterRace.totalStock === 5 && afterRace.reservedStock === 5 && afterRace.availableStock === 0,
      fmt(afterRace),
    );

    /* ---------- Phase 2: bot burst ---------- */
    console.log('\n━━ Phase 2: one bot fires 6 requests in a burst (sliding-window limiter) ━━');
    const botIp = '198.51.100.7';
    const burst = await Promise.all(
      Array.from({ length: 6 }, () =>
        gql(RESERVE, { productId: PRODUCT_ID, userId: 'bot-9000', quantity: 1 }, botIp),
      ),
    );
    const limited = burst.filter((r) => errorCode(r) === 'RATE_LIMITED');
    const passedLimiter = burst.filter((r) => errorCode(r) === 'INSUFFICIENT_STOCK');
    burst.forEach((r, i) => {
      const retry = r.errors?.[0]?.extensions?.retryAfterSeconds;
      console.log(`  attempt ${i + 1}  ${errorCode(r)}${retry ? `  retryAfterSeconds=${retry}` : ''}`);
    });

    check('3 attempts passed the limiter (then hit sold-out stock)', passedLimiter.length === 3, `got ${passedLimiter.length}`);
    check('3 attempts were RATE_LIMITED', limited.length === 3, `got ${limited.length}`);
    check(
      'every RATE_LIMITED error carries retryAfterSeconds > 0',
      limited.length > 0 && limited.every((r) => (r.errors?.[0]?.extensions?.retryAfterSeconds ?? 0) > 0),
    );

    /* ---------- Phase 3: complete, release, expire, recover ---------- */
    console.log('\n━━ Phase 3: checkout, release, TTL expiry, automatic recovery ━━');

    const completed = await gql<{ completeCheckout: { remainingStock: number } }>(COMPLETE, {
      token: winners[0].token,
    });
    console.log(`  ${winners[0].userId} completed checkout -> remainingStock=${completed.data?.completeCheckout.remainingStock}`);
    check('completeCheckout permanently deducts stock (remainingStock=4)', completed.data?.completeCheckout.remainingStock === 4);

    const released = await gql<{ releaseReservation: { availableStock: number } }>(RELEASE, {
      token: winners[1].token,
    });
    console.log(`  ${winners[1].userId} released cart       -> availableStock=${released.data?.releaseReservation.availableStock}`);
    check('releaseReservation returns the unit immediately (available=1)', released.data?.releaseReservation.availableStock === 1);

    const late = await gql(RESERVE, { productId: PRODUCT_ID, userId: 'user-late', quantity: 1 }, '192.0.2.99');
    console.log(`  user-late grabs the released unit  -> ${late.data ? 'reserved' : errorCode(late)}`);
    check('a late buyer can immediately take the released unit', !!late.data?.reserveItem);

    const waitMs = TTL_SECONDS * 1_000 + 1_500;
    console.log(`  ⏳ waiting ${waitMs / 1000}s for the ${TTL_SECONDS}s TTL + sweeper (no manual cleanup)…`);
    await sleep(waitMs);

    const afterExpiry = await snapshot();
    console.log(`  after expiry: ${fmt(afterExpiry)} activeReservations=${afterExpiry.activeReservations.length}`);
    check(
      'stock auto-recovered after TTL (total=4, reserved=0, available=4)',
      afterExpiry.totalStock === 4 &&
        afterExpiry.reservedStock === 0 &&
        afterExpiry.availableStock === 4 &&
        afterExpiry.activeReservations.length === 0,
      fmt(afterExpiry),
    );

    const stale = await gql(COMPLETE, { token: winners[2].token });
    console.log(`  completeCheckout on an expired token -> ${errorCode(stale)}`);
    check('completing an expired reservation fails with RESERVATION_EXPIRED', errorCode(stale) === 'RESERVATION_EXPIRED');

    const resale = await gql(RESERVE, { productId: PRODUCT_ID, userId: 'user-recover', quantity: 4 }, '192.0.2.100');
    console.log(`  user-recover buys the recovered stock (qty 4) -> ${resale.data ? 'reserved' : errorCode(resale)}`);
    check('recovered stock is sellable again', !!resale.data?.reserveItem);
  } finally {
    await app.close();
  }

  const total = passed + failed;
  console.log(`\n${failed === 0 ? '🎉' : '💥'} ${passed}/${total} checks passed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Load test crashed:', err);
  process.exit(1);
});
