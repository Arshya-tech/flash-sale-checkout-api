import { randomUUID } from 'node:crypto';

/* ------------------------------------------------------------------ */
/* Domain types                                                        */
/* ------------------------------------------------------------------ */

export type StoreErrorCode =
  | 'PRODUCT_NOT_FOUND'
  | 'INSUFFICIENT_STOCK'
  | 'RESERVATION_NOT_FOUND'
  | 'RESERVATION_EXPIRED'
  | 'BAD_USER_INPUT';

/** Domain error. The GraphQL layer maps `code` + `details` onto error extensions. */
export class StoreError extends Error {
  readonly code: StoreErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: StoreErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.details = details;
  }
}

export interface Product {
  id: string;
  name: string;
  /** Physical units still owned by the merchant (decremented only on completed checkout). */
  totalStock: number;
}

export interface Reservation {
  token: string;
  productId: string;
  userId: string;
  quantity: number;
  createdAt: number; // epoch ms
  expiresAt: number; // epoch ms
}

export interface ActiveReservationView extends Reservation {
  remainingTtlSeconds: number;
}

export interface ProductSnapshot {
  id: string;
  name: string;
  totalStock: number;
  reservedStock: number;
  availableStock: number;
  activeReservations: ActiveReservationView[];
}

export interface ReserveInput {
  productId: string;
  userId: string;
  quantity: number;
}

export interface CheckoutOutcome {
  reservation: Reservation;
  remainingStock: number;
  completedAt: number;
}

export interface ReleaseOutcome {
  reservation: Reservation;
  availableStock: number;
}

/**
 * Storage abstraction. Every method is async so a Redis-backed implementation
 * (Lua scripts for atomicity, see README) can be dropped in without touching
 * the GraphQL layer.
 */
export interface ReservationStore {
  reserve(input: ReserveInput): Promise<Reservation>;
  complete(token: string): Promise<CheckoutOutcome>;
  release(token: string): Promise<ReleaseOutcome>;
  getProductStatus(productId: string): Promise<ProductSnapshot>;
  /** Eagerly release every expired hold. Returns how many reservations were released. */
  sweep(): Promise<number>;
  close(): void;
}

export const DEFAULT_PRODUCTS: Product[] = [
  { id: 'sneaker-001', name: 'Limited Edition Sneaker (Drop #1)', totalStock: 5 },
  { id: 'hoodie-002', name: 'Staff Hoodie', totalStock: 50 },
];

/** `rsv_1a2b3c4d…f00d` - safe to log or expose. The full token is a bearer secret. */
export function maskToken(token: string): string {
  return `${token.slice(0, 12)}…${token.slice(-4)}`;
}

/* ------------------------------------------------------------------ */
/* In-memory implementation (mimics Redis TTL semantics)               */
/* ------------------------------------------------------------------ */

export type ExpirySource = 'sweeper' | 'lazy';

export interface InMemoryStoreOptions {
  /** How long a reservation holds inventory. */
  ttlMs: number;
  /** Background sweeper cadence. */
  sweepIntervalMs?: number;
  maxQuantityPerReservation?: number;
  /** How long we remember expired tokens so clients get RESERVATION_EXPIRED instead of NOT_FOUND. */
  tombstoneRetentionMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  onExpire?: (released: number, source: ExpirySource) => void;
}

interface ProductState {
  product: Product;
  /** Sum of quantities in `reservations`. Maintained incrementally so reads are O(1). */
  reservedQty: number;
  /**
   * token -> reservation, in insertion order. Because the TTL is a single constant,
   * insertion order IS expiry order, so expiring is "pop from the front until you
   * hit one that is still alive" - O(expired), never O(total).
   */
  reservations: Map<string, Reservation>;
}

const MAX_TOMBSTONES = 100_000;

export class InMemoryReservationStore implements ReservationStore {
  private readonly products = new Map<string, ProductState>();
  private readonly tokenIndex = new Map<string, string>(); // token -> productId
  private readonly tombstones = new Map<string, number>(); // expired token -> expiredAt
  private readonly ttlMs: number;
  private readonly maxQty: number;
  private readonly tombstoneRetentionMs: number;
  private readonly now: () => number;
  private readonly onExpire?: (released: number, source: ExpirySource) => void;
  private readonly timer: NodeJS.Timeout;

  constructor(seed: Product[], options: InMemoryStoreOptions) {
    this.ttlMs = options.ttlMs;
    this.maxQty = options.maxQuantityPerReservation ?? 5;
    this.tombstoneRetentionMs = options.tombstoneRetentionMs ?? 5 * 60_000;
    this.now = options.now ?? Date.now;
    this.onExpire = options.onExpire;

    for (const p of seed) {
      this.products.set(p.id, { product: { ...p }, reservedQty: 0, reservations: new Map() });
    }

    // Background sweeper. unref() so it never keeps the process alive on its own.
    this.timer = setInterval(() => void this.sweep(), options.sweepIntervalMs ?? 1_000);
    this.timer.unref();
  }

  /**
   * ATOMICITY: there is no `await` between the availability check and the write.
   * Node runs this whole body to completion on one event-loop turn, so two
   * concurrent reserve() calls can never interleave between "check" and "set".
   * In Redis the same guarantee comes from running the logic inside one Lua script.
   */
  async reserve(input: ReserveInput): Promise<Reservation> {
    const { productId, quantity } = input;
    const userId = input.userId.trim();

    if (userId.length === 0 || userId.length > 128) {
      throw new StoreError('BAD_USER_INPUT', 'userId must be 1-128 characters.');
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > this.maxQty) {
      throw new StoreError(
        'BAD_USER_INPUT',
        `quantity must be an integer between 1 and ${this.maxQty}.`,
        { maxQuantityPerReservation: this.maxQty },
      );
    }

    const state = this.mustGetProduct(productId);
    const now = this.now();
    this.lazyExpire(state, now); // lazy expiration: never trust a stale counter

    const available = state.product.totalStock - state.reservedQty;
    if (quantity > available) {
      throw new StoreError(
        'INSUFFICIENT_STOCK',
        `Only ${available} unit(s) available for "${productId}".`,
        { requested: quantity, available },
      );
    }

    const reservation: Reservation = {
      token: `rsv_${randomUUID()}`,
      productId,
      userId,
      quantity,
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    state.reservations.set(reservation.token, reservation);
    state.reservedQty += quantity;
    this.tokenIndex.set(reservation.token, productId);
    return reservation;
  }

  async complete(token: string): Promise<CheckoutOutcome> {
    const now = this.now();
    const { state, reservation } = this.lookupLive(token, now);

    this.drop(state, reservation);
    state.product.totalStock -= reservation.quantity; // permanent deduction
    return { reservation, remainingStock: state.product.totalStock, completedAt: now };
  }

  async release(token: string): Promise<ReleaseOutcome> {
    const now = this.now();
    const { state, reservation } = this.lookupLive(token, now);

    this.drop(state, reservation);
    return { reservation, availableStock: state.product.totalStock - state.reservedQty };
  }

  async getProductStatus(productId: string): Promise<ProductSnapshot> {
    const state = this.mustGetProduct(productId);
    const now = this.now();
    this.lazyExpire(state, now);

    return {
      id: state.product.id,
      name: state.product.name,
      totalStock: state.product.totalStock,
      reservedStock: state.reservedQty,
      availableStock: state.product.totalStock - state.reservedQty,
      activeReservations: Array.from(state.reservations.values()).map((r) => ({
        ...r,
        remainingTtlSeconds: Math.max(0, Math.ceil((r.expiresAt - now) / 1000)),
      })),
    };
  }

  async sweep(): Promise<number> {
    const now = this.now();
    let released = 0;
    for (const state of this.products.values()) {
      released += this.expireDue(state, now);
    }

    // Garbage-collect tombstones (insertion-ordered, so stop at the first fresh one).
    const cutoff = now - this.tombstoneRetentionMs;
    for (const [token, at] of this.tombstones) {
      if (at > cutoff) break;
      this.tombstones.delete(token);
    }

    if (released > 0) this.onExpire?.(released, 'sweeper');
    return released;
  }

  close(): void {
    clearInterval(this.timer);
  }

  /** Test/diagnostic helper: number of tracked live reservations + tombstones. */
  debugSizes(): { liveReservations: number; tombstones: number } {
    return { liveReservations: this.tokenIndex.size, tombstones: this.tombstones.size };
  }

  /* ----------------------------- internals ----------------------------- */

  private mustGetProduct(productId: string): ProductState {
    const state = this.products.get(productId);
    if (!state) {
      throw new StoreError('PRODUCT_NOT_FOUND', `Product "${productId}" does not exist.`, { productId });
    }
    return state;
  }

  /** Finds a live reservation or throws NOT_FOUND / EXPIRED. Releases it if it just expired. */
  private lookupLive(token: string, now: number): { state: ProductState; reservation: Reservation } {
    const productId = this.tokenIndex.get(token);
    if (productId === undefined) {
      const expiredAt = this.tombstones.get(token);
      if (expiredAt !== undefined) {
        throw new StoreError('RESERVATION_EXPIRED', 'This reservation has expired and the stock was released.', {
          expiredAt: new Date(expiredAt).toISOString(),
        });
      }
      throw new StoreError('RESERVATION_NOT_FOUND', 'No active reservation matches this token.');
    }

    const state = this.mustGetProduct(productId);
    const reservation = state.reservations.get(token)!;

    if (reservation.expiresAt <= now) {
      // Lazy expiration: the sweeper hasn't reached it yet, so expire it right now.
      this.lazyExpire(state, now);
      throw new StoreError('RESERVATION_EXPIRED', 'This reservation has expired and the stock was released.', {
        expiredAt: new Date(reservation.expiresAt).toISOString(),
      });
    }
    return { state, reservation };
  }

  private lazyExpire(state: ProductState, now: number): void {
    const released = this.expireDue(state, now);
    if (released > 0) this.onExpire?.(released, 'lazy');
  }

  /** Releases every expired hold of one product. Safe to delete from a Map while iterating it. */
  private expireDue(state: ProductState, now: number): number {
    let released = 0;
    for (const reservation of state.reservations.values()) {
      if (reservation.expiresAt > now) break; // everything after this is younger
      this.drop(state, reservation);
      this.bury(reservation.token, now);
      released++;
    }
    return released;
  }

  private drop(state: ProductState, reservation: Reservation): void {
    state.reservations.delete(reservation.token);
    state.reservedQty -= reservation.quantity;
    this.tokenIndex.delete(reservation.token);
  }

  private bury(token: string, now: number): void {
    this.tombstones.set(token, now);
    if (this.tombstones.size > MAX_TOMBSTONES) {
      const oldest = this.tombstones.keys().next().value;
      if (oldest !== undefined) this.tombstones.delete(oldest);
    }
  }
}
