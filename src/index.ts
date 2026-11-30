import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createYoga } from 'graphql-yoga';
import { buildSchema, type GraphQLContext } from './schema';
import {
  DEFAULT_PRODUCTS,
  InMemoryReservationStore,
  type Product,
} from './store/reservationStore';
import { InMemorySlidingWindowStore, RateLimiter } from './middleware/rateLimiter';

export interface AppConfig {
  port: number;
  ttlSeconds: number;
  sweepIntervalMs: number;
  rateLimit: { limit: number; windowMs: number };
  /** Trust X-Forwarded-For. Only enable behind a load balancer you control. */
  trustProxy: boolean;
  products: Product[];
  quiet: boolean;
}

export interface RunningServer {
  url: string;
  config: AppConfig;
  close: () => Promise<void>;
}

const intFromEnv = (name: string, fallback: number): number => {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export function loadConfig(): AppConfig {
  return {
    port: intFromEnv('PORT', 4000),
    ttlSeconds: intFromEnv('RESERVATION_TTL_SECONDS', 60),
    sweepIntervalMs: intFromEnv('SWEEP_INTERVAL_MS', 1_000),
    rateLimit: {
      limit: intFromEnv('RATE_LIMIT_MAX', 3),
      windowMs: intFromEnv('RATE_LIMIT_WINDOW_SECONDS', 10) * 1_000,
    },
    // Demo default is "true" so the load test can simulate many client IPs.
    // Set TRUST_PROXY=false when the API is exposed directly to the internet.
    trustProxy: process.env.TRUST_PROXY !== 'false',
    products: DEFAULT_PRODUCTS,
    quiet: false,
  };
}

function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const header = req.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header[0] : header;
    const first = raw?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

const PLAYGROUND_QUERY = `# Flash-Sale Checkout API - pick an operation with the play button.
# 1) Check stock, 2) reserve, 3) paste the token into Complete or Release.

query Status {
  productStatus(id: "sneaker-001") {
    totalStock
    reservedStock
    availableStock
    activeReservations { tokenPreview userId quantity remainingTtlSeconds expiresAt }
  }
}

mutation Reserve {
  reserveItem(productId: "sneaker-001", userId: "alice", quantity: 1) {
    reservationToken
    expiresAt
    ttlSeconds
  }
}

mutation Complete {
  completeCheckout(reservationToken: "PASTE_TOKEN_HERE") {
    remainingStock
    completedAt
  }
}

mutation Release {
  releaseReservation(reservationToken: "PASTE_TOKEN_HERE") {
    quantityReleased
    availableStock
  }
}
`;

export async function startServer(overrides: Partial<AppConfig> = {}): Promise<RunningServer> {
  const config: AppConfig = { ...loadConfig(), ...overrides };
  const log = config.quiet ? () => undefined : (message: string) => console.log(message);

  const store = new InMemoryReservationStore(config.products, {
    ttlMs: config.ttlSeconds * 1_000,
    sweepIntervalMs: config.sweepIntervalMs,
    onExpire: (released, source) =>
      log(`[expiry] ${source} released ${released} expired reservation(s)`),
  });
  const limiter = new RateLimiter(new InMemorySlidingWindowStore(), config.rateLimit);

  const schema = buildSchema({ store, limiter, ttlSeconds: config.ttlSeconds, log });

  const yoga = createYoga<{ req: IncomingMessage }, GraphQLContext>({
    schema,
    graphqlEndpoint: '/graphql',
    logging: false,
    graphiql: { title: 'Flash-Sale Checkout API', defaultQuery: PLAYGROUND_QUERY },
    context: ({ req }) => ({ ip: clientIp(req, config.trustProxy) }),
  });

  const server: Server = createServer(yoga);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, () => resolve());
  });

  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://localhost:${port}/graphql`,
    config,
    close: async () => {
      store.close();
      limiter.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

if (require.main === module) {
  startServer()
    .then((app) => {
      const { config } = app;
      const seeded = config.products.map((p) => `${p.id} (${p.totalStock} units)`).join(', ');
      console.log('⚡ Flash-Sale Checkout API ready');
      console.log(`   GraphiQL playground  → ${app.url}`);
      console.log(`   Reservation TTL      → ${config.ttlSeconds}s (sweeper every ${config.sweepIntervalMs}ms)`);
      console.log(
        `   Rate limit           → ${config.rateLimit.limit} attempts / ${config.rateLimit.windowMs / 1000}s per userId and per IP`,
      );
      console.log(`   Seeded products      → ${seeded}`);

      const shutdown = async () => {
        console.log('\nShutting down…');
        await app.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}
