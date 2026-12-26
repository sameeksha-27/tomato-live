import { Router, type Request } from 'express';
import { z } from 'zod';
import { auth, assertSelf } from './auth.js';
import { config } from './config.js';
import { badRequest, forbidden, notFound } from './errors.js';
import { parse, pointSchema } from './validate.js';
import { limit } from './rateLimit.js';
import { pool } from './db.js';
import { createOrder, changeStatus, orderDetails, statusSchema, findOrder, assertCanSee } from './modules/orders.js';
import { saveLocation } from './modules/locations.js';
import { publishRiderLocation, openStream } from './modules/tracking.js';
import { acceptOffer, rejectOffer, pendingOffers, surgeState } from './modules/dispatch.js';
import { mockPay } from './modules/payments.js';
import { ask, askSchema, delayReport } from './modules/support.js';
import { actorsSchema, createActors } from './modules/actors.js';
import { invariants, demoBoard } from './modules/ops.js';
import { startDemo } from './modules/demo.js';

export const api = Router();
const id = (req: Request, name = 'id') => String(req.params[name]);
const byUser = (req: Request) => req.user!.id;

// ----- Orders -----
api.post('/orders', auth('customer', 'admin'), limit('orders', config.rateLimitOrdersPerMin, byUser), async (req, res) => {
  const key = req.header('Idempotency-Key')?.trim();
  if (!key || key.length > 200) throw badRequest('Idempotency-Key header is required (max 200 characters)');
  const { order, replayed } = await createOrder(req.user!, key, req.body);
  if (replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.status(replayed ? 200 : 201).json(order);
});

api.get('/orders/:id', auth(), async (req, res) => {
  res.json(await orderDetails(req.user!, id(req)));
});

api.post('/orders/:id/status', auth(), async (req, res) => {
  const { status } = parse(statusSchema, req.body);
  res.json(await changeStatus(req.user!, id(req), status));
});

api.get('/orders/:id/track', auth(), async (req, res) => {
  assertCanSee(req.user!, await findOrder(id(req))); // check access before opening the stream
  await openStream(id(req), res);
});

// ----- Lists used by the mobile app -----
api.get('/restaurants', auth('customer'), async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name FROM users
     WHERE role='restaurant' AND email IS NOT NULL AND is_demo=false AND lat IS NOT NULL
     ORDER BY created_at DESC LIMIT 50`);
  res.json({ restaurants: rows });
});

api.get('/orders', auth('customer', 'restaurant', 'rider'), async (req, res) => {
  const column = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: 'id' }[req.user!.role];
  const { rows } = await pool.query(
    `SELECT o.id, o.status, o.total::float AS total, u.name AS restaurant
     FROM orders o JOIN users u ON u.id = o.restaurant_id
     WHERE o.${column} = $1 ORDER BY o.created_at DESC LIMIT 30`, [req.user!.id]);
  res.json({ orders: rows });
});

// ----- Riders -----
api.post('/riders/:id/location', auth('rider', 'admin'),
  limit('pings', config.rateLimitPingsPerMin, byUser), async (req, res) => {
    assertSelf(req, id(req));
    const saved = await saveLocation(id(req), parse(pointSchema, req.body));
    await publishRiderLocation(id(req));
    res.json({ ok: true, at: new Date(saved.at).toISOString() });
  });

api.get('/riders/:id/offers', auth('rider', 'admin'), async (req, res) => {
  assertSelf(req, id(req));
  res.json({ offers: await pendingOffers(id(req)) });
});

api.post('/riders/:id/offers/:offerId/accept', auth('rider', 'admin'), async (req, res) => {
  assertSelf(req, id(req));
  const orderId = await acceptOffer(id(req, 'offerId'), id(req));
  res.json({ accepted: true, offer_id: id(req, 'offerId'), order_id: orderId });
});

api.post('/riders/:id/offers/:offerId/reject', auth('rider', 'admin'), async (req, res) => {
  assertSelf(req, id(req));
  await rejectOffer(id(req, 'offerId'), id(req));
  res.json({ rejected: true });
});

// Bonus: the stop order for a rider carrying a batch (all pickups, then drops).
api.get('/riders/:id/route', auth('rider', 'admin'), async (req, res) => {
  assertSelf(req, id(req));
  const { rows } = await pool.query(
    `SELECT id, status, batch_id, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders
     WHERE rider_id=$1 AND status IN ('READY','PICKED_UP') ORDER BY assigned_at`, [id(req)]);
  res.json({
    stops: [
      ...rows.filter((o) => o.status === 'READY').map((o) => ({ type: 'PICKUP', order_id: o.id, lat: o.pickup_lat, lng: o.pickup_lng })),
      ...rows.map((o) => ({ type: 'DROP', order_id: o.id, lat: o.drop_lat, lng: o.drop_lng })),
    ],
  });
});

// ----- Payments (the webhook itself is in app.ts because it needs the raw body) -----
api.post('/payments/mock/pay', auth('customer', 'admin'), async (req, res) => {
  if (!config.enableMockPay) throw notFound('Route');
  const { order_id } = parse(z.object({ order_id: z.string() }), req.body);
  const order = await findOrder(order_id);
  assertCanSee(req.user!, order);
  res.json(await mockPay(order_id, Number(order.total)));
});

// ----- AI support and operations -----
api.post('/support/ask', auth('customer', 'restaurant', 'admin'), limit('support', 20, byUser), async (req, res) => {
  const input = parse(askSchema, req.body);
  if (req.user!.role === 'admin' && !input.order_id) throw badRequest('order_id is required for admin');
  res.json(await ask(req.user!, input));
});
api.get('/ops/delays', auth('admin'), async (req, res) => { res.json(await delayReport(req.user!)); });
api.get('/ops/surge', auth('admin'), async (_req, res) => { res.json(await surgeState()); });
api.get('/ops/invariants', async (_req, res) => { res.json(await invariants()); }); // counts only, safe to be public

// ----- Test hook and demo -----
api.post('/eval/actors', async (req, res) => {
  if (!config.enableEval) throw forbidden('Set ENABLE_EVAL=true to use this endpoint');
  res.status(201).json(await createActors(parse(actorsSchema, req.body)));
});
api.post('/demo/start', limit('demo', 6, (req) => req.ip ?? ''), async (_req, res) => {
  if (!config.enableDemo) throw notFound('Route');
  res.status(202).json(await startDemo());
});
api.get('/demo/board', async (_req, res) => {
  if (!config.enableDemo) throw notFound('Route');
  res.json(await demoBoard());
});
