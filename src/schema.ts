import { GraphQLError } from 'graphql';
import { createSchema } from 'graphql-yoga';
import { StoreError, maskToken, type ReservationStore } from './store/reservationStore';
import { rateLimited, type RateLimiter } from './middleware/rateLimiter';

export interface GraphQLContext {
  ip: string;
}

export interface SchemaDeps {
  store: ReservationStore;
  limiter: RateLimiter;
  ttlSeconds: number;
  log: (message: string) => void;
}

export const typeDefs = /* GraphQL */ `
  type Query {
    """
    Live inventory picture for one product. Expired holds are released first
    (lazy expiration), so the numbers are never stale.
    """
    productStatus(id: ID!): ProductStatus!
  }

  type Mutation {
    """
    Atomically hold inventory for the configured TTL (default 60s).
    Rate limited per userId and per IP. Errors: RATE_LIMITED,
    INSUFFICIENT_STOCK, PRODUCT_NOT_FOUND, BAD_USER_INPUT.
    """
    reserveItem(productId: ID!, userId: String!, quantity: Int!): Reservation!

    """
    Convert a live reservation into a sale: permanently deducts stock.
    Errors: RESERVATION_EXPIRED, RESERVATION_NOT_FOUND.
    """
    completeCheckout(reservationToken: String!): CheckoutReceipt!

    """
    Cancel a cart and return the held units to the pool immediately.
    Errors: RESERVATION_EXPIRED, RESERVATION_NOT_FOUND.
    """
    releaseReservation(reservationToken: String!): ReleaseReceipt!
  }

  type ProductStatus {
    id: ID!
    name: String!
    "Units the merchant still physically owns (only completed checkouts reduce this)."
    totalStock: Int!
    "Units currently held by live reservations."
    reservedStock: Int!
    "totalStock - reservedStock: what the next shopper can actually get."
    availableStock: Int!
    activeReservations: [ActiveReservation!]!
  }

  type ActiveReservation {
    "Masked on purpose: the full token is a bearer secret that can complete or cancel the cart."
    tokenPreview: String!
    userId: String!
    quantity: Int!
    expiresAt: String!
    remainingTtlSeconds: Int!
  }

  type Reservation {
    reservationToken: String!
    productId: ID!
    userId: String!
    quantity: Int!
    expiresAt: String!
    ttlSeconds: Int!
  }

  type CheckoutReceipt {
    reservationToken: String!
    productId: ID!
    userId: String!
    quantity: Int!
    remainingStock: Int!
    completedAt: String!
  }

  type ReleaseReceipt {
    reservationToken: String!
    productId: ID!
    quantityReleased: Int!
    availableStock: Int!
  }
`;

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

export function buildSchema({ store, limiter, ttlSeconds, log }: SchemaDeps) {
  /** Translates domain errors into GraphQL errors with machine-readable extensions. */
  async function guard<T>(op: string, context: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof StoreError) {
        log(`[${op}] FAIL ${context} code=${err.code}`);
        throw new GraphQLError(err.message, { extensions: { code: err.code, ...err.details } });
      }
      throw err; // unexpected -> Yoga masks it as "Unexpected error."
    }
  }

  const reserveItem = rateLimited<
    { productId: string; userId: string; quantity: number },
    unknown,
    GraphQLContext
  >(
    limiter,
    'reserveItem',
    (args, ctx) => ({ userId: args.userId, ip: ctx.ip }),
    {
      onLimited: (identity, retryAfterSeconds) =>
        log(`[reserve] RATE_LIMITED user=${identity.userId} ip=${identity.ip} retryAfter=${retryAfterSeconds}s`),
    },
  )((_parent, args) =>
    guard('reserve', `user=${args.userId} product=${args.productId}`, async () => {
      const r = await store.reserve(args);
      log(`[reserve] OK user=${r.userId} product=${r.productId} qty=${r.quantity} token=${maskToken(r.token)}`);
      return {
        reservationToken: r.token,
        productId: r.productId,
        userId: r.userId,
        quantity: r.quantity,
        expiresAt: iso(r.expiresAt),
        ttlSeconds,
      };
    }),
  );

  return createSchema<any>({
    typeDefs,
    resolvers: {
      Query: {
        productStatus: (_parent: unknown, args: { id: string }) =>
          guard('status', `product=${args.id}`, async () => {
            const s = await store.getProductStatus(args.id);
            return {
              id: s.id,
              name: s.name,
              totalStock: s.totalStock,
              reservedStock: s.reservedStock,
              availableStock: s.availableStock,
              activeReservations: s.activeReservations.map((r) => ({
                tokenPreview: maskToken(r.token),
                userId: r.userId,
                quantity: r.quantity,
                expiresAt: iso(r.expiresAt),
                remainingTtlSeconds: r.remainingTtlSeconds,
              })),
            };
          }),
      },

      Mutation: {
        reserveItem,

        completeCheckout: (_parent: unknown, args: { reservationToken: string }) =>
          guard('checkout', `token=${maskToken(args.reservationToken)}`, async () => {
            const out = await store.complete(args.reservationToken);
            const r = out.reservation;
            log(
              `[checkout] OK token=${maskToken(r.token)} product=${r.productId} qty=${r.quantity} remaining=${out.remainingStock}`,
            );
            return {
              reservationToken: r.token,
              productId: r.productId,
              userId: r.userId,
              quantity: r.quantity,
              remainingStock: out.remainingStock,
              completedAt: iso(out.completedAt),
            };
          }),

        releaseReservation: (_parent: unknown, args: { reservationToken: string }) =>
          guard('release', `token=${maskToken(args.reservationToken)}`, async () => {
            const out = await store.release(args.reservationToken);
            const r = out.reservation;
            log(
              `[release] OK token=${maskToken(r.token)} product=${r.productId} qty=${r.quantity} available=${out.availableStock}`,
            );
            return {
              reservationToken: r.token,
              productId: r.productId,
              quantityReleased: r.quantity,
              availableStock: out.availableStock,
            };
          }),
      },
    },
  });
}
