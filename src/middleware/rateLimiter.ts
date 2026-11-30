import { GraphQLError } from 'graphql';

/* ------------------------------------------------------------------ */
/* Storage abstraction                                                 */
/* ------------------------------------------------------------------ */

export interface RateLimitDecision {
  allowed: boolean;
  /** Attempts left in the current window after this one (0 when blocked). */
  remaining: number;
  /** When blocked: how long until the oldest counted hit leaves the window. */
  retryAfterMs: number;
}

/**
 * Sliding-window-LOG storage. `tryAcquire` is all-or-nothing across `keys`:
 * if ANY key is over its limit nothing is recorded; otherwise ALL keys are
 * recorded. A Redis implementation is one Lua script over several ZSET keys
 * (ZREMRANGEBYSCORE -> ZCARD -> ZADD + PEXPIRE) so it stays atomic.
 */
export interface SlidingWindowStore {
  tryAcquire(keys: string[], limit: number, windowMs: number): Promise<RateLimitDecision>;
  close(): void;
}

export interface InMemorySlidingWindowOptions {
  now?: () => number;
  gcIntervalMs?: number;
}

export class InMemorySlidingWindowStore implements SlidingWindowStore {
  private readonly hits = new Map<string, number[]>(); // key -> ascending hit timestamps
  private readonly now: () => number;
  private readonly timer: NodeJS.Timeout;
  private maxWindowMs = 0;

  constructor(options: InMemorySlidingWindowOptions = {}) {
    this.now = options.now ?? Date.now;
    // Mimics Redis key expiry: idle keys are dropped so memory stays bounded.
    this.timer = setInterval(() => this.gc(), options.gcIntervalMs ?? 5_000);
    this.timer.unref();
  }

  async tryAcquire(keys: string[], limit: number, windowMs: number): Promise<RateLimitDecision> {
    // Synchronous body => atomic on the event loop (no await before the write).
    const now = this.now();
    this.maxWindowMs = Math.max(this.maxWindowMs, windowMs);
    const cutoff = now - windowMs;

    const logs = keys.map((key) => this.liveLog(key, cutoff));

    let retryAfterMs = 0;
    let remaining = limit;
    for (const log of logs) {
      remaining = Math.min(remaining, limit - log.length);
      if (log.length >= limit) {
        // log[0] > cutoff, so this is always > 0
        retryAfterMs = Math.max(retryAfterMs, log[0] + windowMs - now);
      }
    }
    if (retryAfterMs > 0) {
      return { allowed: false, remaining: 0, retryAfterMs };
    }

    logs.forEach((log, i) => {
      log.push(now);
      this.hits.set(keys[i], log);
    });
    return { allowed: true, remaining: remaining - 1, retryAfterMs: 0 };
  }

  close(): void {
    clearInterval(this.timer);
  }

  /** Number of tracked keys (used by tests to prove there is no leak). */
  size(): number {
    return this.hits.size;
  }

  /** Drops timestamps that already left the window and returns the live log. */
  private liveLog(key: string, cutoff: number): number[] {
    const log = this.hits.get(key) ?? [];
    let stale = 0;
    while (stale < log.length && log[stale] <= cutoff) stale++;
    if (stale > 0) log.splice(0, stale);
    return log;
  }

  private gc(): void {
    const cutoff = this.now() - this.maxWindowMs;
    for (const [key, log] of this.hits) {
      if (log.length === 0 || log[log.length - 1] <= cutoff) this.hits.delete(key);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Limiter + GraphQL middleware                                        */
/* ------------------------------------------------------------------ */

export interface RateLimitConfig {
  limit: number;
  windowMs: number;
}

export interface RateLimitIdentity {
  userId?: string;
  ip?: string;
}

export class RateLimiter {
  readonly limit: number;
  readonly windowMs: number;
  private readonly store: SlidingWindowStore;

  constructor(store: SlidingWindowStore, config: RateLimitConfig) {
    this.store = store;
    this.limit = config.limit;
    this.windowMs = config.windowMs;
  }

  /** Counts one attempt against BOTH the userId and the IP bucket (all-or-nothing). */
  async check(scope: string, identity: RateLimitIdentity): Promise<RateLimitDecision> {
    const keys: string[] = [];
    if (identity.userId) {
      // Normalised + length-capped so "Bot", " bot " and "BOT" share one bucket
      // and a giant userId cannot bloat memory.
      keys.push(`rl:${scope}:user:${identity.userId.trim().toLowerCase().slice(0, 128)}`);
    }
    if (identity.ip) {
      keys.push(`rl:${scope}:ip:${identity.ip}`);
    }
    if (keys.length === 0) {
      return { allowed: true, remaining: this.limit, retryAfterMs: 0 };
    }
    return this.store.tryAcquire(keys, this.limit, this.windowMs);
  }

  close(): void {
    this.store.close();
  }
}

export type Resolver<TArgs, TResult, TContext> = (
  parent: unknown,
  args: TArgs,
  context: TContext,
  info: unknown,
) => TResult | Promise<TResult>;

export interface RateLimitedOptions {
  /** Observability hook, called whenever a request is rejected. */
  onLimited?: (identity: RateLimitIdentity, retryAfterSeconds: number) => void;
}

/**
 * Resolver middleware (higher-order function):
 *
 *   reserveItem: rateLimited(limiter, 'reserveItem', identify)(actualResolver)
 *
 * Runs BEFORE the wrapped resolver, so a bot never reaches the inventory lock.
 */
export function rateLimited<TArgs, TResult, TContext>(
  limiter: RateLimiter,
  scope: string,
  identify: (args: TArgs, context: TContext) => RateLimitIdentity,
  options: RateLimitedOptions = {},
) {
  return (next: Resolver<TArgs, TResult, TContext>): Resolver<TArgs, TResult, TContext> =>
    async (parent, args, context, info) => {
      const identity = identify(args, context);
      const decision = await limiter.check(scope, identity);

      if (!decision.allowed) {
        const retryAfterSeconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
        options.onLimited?.(identity, retryAfterSeconds);
        throw new GraphQLError(
          `Too many attempts. Retry in ${retryAfterSeconds}s.`,
          {
            extensions: {
              code: 'RATE_LIMITED',
              retryAfterSeconds,
              limit: limiter.limit,
              windowSeconds: limiter.windowMs / 1000,
            },
          },
        );
      }
      return next(parent, args, context, info);
    };
}
