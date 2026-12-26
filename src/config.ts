// All settings come from environment variables. Defaults work for local development.
const env = process.env;
const num = (key: string, fallback: number) => Number(env[key] ?? fallback);
const flag = (key: string, fallback: boolean) => (env[key] ?? String(fallback)) === 'true';
const production = env.NODE_ENV === 'production';

if (production && !env.JWT_SECRET) throw new Error('JWT_SECRET is required in production');

export const config = {
  port: num('PORT', 3000),
  databaseUrl: env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
  jwtSecret: env.JWT_SECRET ?? 'dev-only-secret',
  webhookSecret: env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceSec: num('WEBHOOK_TOLERANCE_SECONDS', 300),
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  enableEval: flag('ENABLE_EVAL', !production),
  enableDemo: flag('ENABLE_DEMO', true),
  enableMockPay: flag('ENABLE_MOCK_PAY', true),
  anthropicKey: env.ANTHROPIC_API_KEY,
  anthropicModel: env.ANTHROPIC_MODEL ?? 'claude-haiku-5-5',

  offerTimeoutSec: num('OFFER_TIMEOUT_SECONDS', 30),
  riderOfflineSec: num('RIDER_OFFLINE_SECONDS', 60),
  radiusKm: num('DISPATCH_RADIUS_KM', 3),
  surgeRadiusKm: num('DISPATCH_SURGE_RADIUS_KM', 6),
  surgeRatio: num('SURGE_RATIO', 1.5),
  reofferCooldownSec: num('REOFFER_COOLDOWN_SECONDS', 90),
  maxDispatchWaitMin: num('DISPATCH_MAX_WAIT_MINUTES', 10),
  sweepMs: num('SWEEP_INTERVAL_MS', 2000),
  batchDropKm: num('BATCH_DROP_KM', 2),
  rateLimitOrdersPerMin: num('RATE_LIMIT_ORDERS', 600),
  rateLimitPingsPerMin: num('RATE_LIMIT_PINGS', 120),
};
