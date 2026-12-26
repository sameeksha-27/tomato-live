import express, { type ErrorRequestHandler } from 'express';
import swagger from 'swagger-ui-express';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { authRouter } from './auth.js';
import { api } from './routes.js';
import { openapi } from './openapi.js';
import { handleWebhook } from './modules/payments.js';
import { AppError, notFound } from './errors.js';
import { log } from './log.js';
import { pool } from './db.js';
import { redis } from './redis.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.setHeader('X-Request-Id', (res.locals.requestId = randomUUID()));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer'); // keeps ?token= out of referrer headers
    next();
  });

  // Lets a web frontend on another domain call this API. Safe here: auth is a Bearer token, not a cookie.
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key');
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, Idempotent-Replayed');
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    next();
  });

  // Must come before express.json(): the signature is computed over the exact bytes received.
  app.post('/api/payments/webhook', express.raw({ type: '*/*', limit: '100kb' }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res.json(await handleWebhook(req.header('X-Signature'), raw));
  });

  app.use(express.json({ limit: '100kb' }));
  app.use('/api/auth', authRouter);
  app.use('/api', api);

  app.get('/openapi.json', (_req, res) => { res.json(openapi); });
  app.use('/docs', swagger.serve, swagger.setup(openapi));
  app.get('/health', async (_req, res) => {
    await Promise.all([pool.query('SELECT 1'), redis.ping()]);
    res.json({ ok: true, uptime_seconds: Math.round(process.uptime()) });
  });
  const demoPage = fileURLToPath(new URL('../public/demo.html', import.meta.url));
  app.get(['/', '/demo'], (_req, res) => { res.sendFile(demoPage); });

  app.use(() => { throw notFound('Route'); });

  // Every error leaves the server in the same shape.
  const onError: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    let error = err as AppError;
    if (!(err instanceof AppError)) {
      if (err.type === 'entity.parse.failed') error = new AppError(400, 'INVALID_JSON', 'Body is not valid JSON');
      else if (err.type === 'entity.too.large') error = new AppError(413, 'BODY_TOO_LARGE', 'Request body is too large');
      else {
        log.error({ err, requestId: res.locals.requestId }, 'unhandled error');
        error = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong');
      }
    }
    res.status(error.status).json({
      error: { code: error.code, message: error.message, details: error.details, request_id: res.locals.requestId },
    });
  };
  app.use(onError);
  return app;
}
