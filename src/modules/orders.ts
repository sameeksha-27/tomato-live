import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { pool, tx, newId } from '../db.js';
import type { User } from '../auth.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../errors.js';
import { pointSchema, parse } from '../validate.js';
import { addEvent } from './dispatch.js';
import { syncOrder, snapshot } from './tracking.js';
import { enqueueDispatch } from '../queue.js';

const orderShape = z.object({
  restaurant_id: z.string().min(1),
  items: z.array(z.object({
    name: z.string().min(1).max(100).default('item'),
    qty: z.number().int().min(1).max(50).default(1),
    price: z.number().min(0).max(100_000).default(0),
  })).max(50).default([]),
  total: z.number().min(0).max(1_000_000).optional(),
  drop: pointSchema.optional(),
  customer_id: z.string().optional(), // used only when an admin places the order
});

export const orderSchema = orderShape;

/** Accepts common spellings, so a client is not rejected for camelCase. */
function normalise(body: any) {
  if (!body || typeof body !== 'object') return body;
  return {
    ...body,
    restaurant_id: body.restaurant_id ?? body.restaurantId,
    drop: body.drop ?? body.delivery_location ?? body.location,
  };
}

const orderJson = (o: any) => ({
  id: o.id, status: o.status, total: Number(o.total), payment_status: o.payment_status,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id, batch_id: o.batch_id,
  items: o.items,
  pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng },
  created_at: o.created_at, accepted_at: o.accepted_at, ready_at: o.ready_at, assigned_at: o.assigned_at,
  picked_up_at: o.picked_up_at, delivered_at: o.delivered_at, cancelled_at: o.cancelled_at,
});

export async function findOrder(id: string) {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id=$1', [id]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

export function assertCanSee(user: User, order: any) {
  const owner = { customer: order.customer_id, restaurant: order.restaurant_id, rider: order.rider_id, admin: user.id };
  if (owner[user.role] !== user.id) throw notFound('Order'); // do not reveal other people's orders
}

/** Idempotent: the same Idempotency-Key always returns the same order. */
export async function createOrder(user: User, key: string, rawBody: unknown, isDemo = false) {
  const body = parse(orderSchema, normalise(rawBody));
  const customerId = user.role === 'admin' ? body.customer_id : user.id;
  if (!customerId) throw badRequest('customer_id is required for admin');
  const requestHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const orderId = newId('ord');

  const result = await tx(async (db) => {
    // A second request with the same key waits here until the first one commits.
    const claimed = await db.query(
      `INSERT INTO idempotency_keys (user_id, key, request_hash, order_id) VALUES ($1,$2,$3,$4)
       ON CONFLICT DO NOTHING`, [user.id, key, requestHash, orderId]);
    if (!claimed.rowCount) {
      const { rows } = await db.query('SELECT * FROM idempotency_keys WHERE user_id=$1 AND key=$2', [user.id, key]);
      if (rows[0].request_hash !== requestHash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This key was already used with a different request');
      }
      return { id: rows[0].order_id as string, replayed: true };
    }
    const restaurant = (await db.query(
      `SELECT lat, lng FROM users WHERE id=$1 AND role='restaurant'`, [body.restaurant_id])).rows[0];
    if (!restaurant) throw notFound('Restaurant');
    const customer = (await db.query(
      `SELECT lat, lng FROM users WHERE id=$1 AND role='customer'`, [customerId])).rows[0];
    if (!customer) throw notFound('Customer');
    const pickup = { lat: restaurant.lat ?? body.drop?.lat, lng: restaurant.lng ?? body.drop?.lng };
    if (pickup.lat == null) throw badRequest('Restaurant has no location');
    const drop = body.drop ?? (customer.lat != null ? customer : { lat: pickup.lat + 0.008, lng: pickup.lng + 0.008 });
    // Prices are summed on the server when items are priced.
    const itemTotal = body.items.reduce((sum, i) => sum + i.qty * i.price, 0);
    const total = itemTotal > 0 ? itemTotal : (body.total ?? 100);

    await db.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, total, items, pickup_lat, pickup_lng, drop_lat, drop_lng, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [orderId, customerId, body.restaurant_id, total.toFixed(2), JSON.stringify(body.items),
        pickup.lat, pickup.lng, drop.lat, drop.lng, isDemo]);
    await addEvent(db, orderId, 'PLACED', user.id);
    return { id: orderId, replayed: false };
  });

  if (!result.replayed) await syncOrder(result.id);
  return { order: orderJson(await findOrder(result.id)), replayed: result.replayed };
}

// ---------------- State machine ----------------
type Status = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';

// from -> to -> who may do it
export const transitions: Record<Status, Partial<Record<Status, User['role'][]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};
export const statusSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});
const timeColumn = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
} as const;

async function releaseRider(db: pg.PoolClient, order: any, cancelled: boolean) {
  if (cancelled) {
    const open = await db.query(
      `UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='PENDING' RETURNING rider_id`, [order.id]);
    for (const o of open.rows) await db.query('UPDATE riders SET reserved = reserved - 1 WHERE id=$1', [o.rider_id]);
  }
  if (order.rider_id) await db.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id=$1', [order.rider_id]);
}

export async function changeStatus(user: User, orderId: string, to: Exclude<Status, 'PLACED'>) {
  await tx(async (db) => {
    const order = (await db.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
    if (!order) throw notFound('Order');
    assertCanSee(user, order);
    const allowed = transitions[order.status as Status][to];
    if (!allowed) throw conflict('ILLEGAL_TRANSITION', `Cannot move from ${order.status} to ${to}`);
    if (!allowed.includes(user.role)) throw forbidden(`A ${user.role} cannot move this order to ${to}`);
    if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw conflict('PAYMENT_REQUIRED', 'The order can be accepted only after payment succeeds');
    }
    if (to === 'PICKED_UP' && !order.rider_id) throw conflict('NO_RIDER', 'No rider is assigned yet');

    await db.query(`UPDATE orders SET status=$2, ${timeColumn[to]}=clock_timestamp() WHERE id=$1`, [orderId, to]);
    if (to === 'DELIVERED') await releaseRider(db, order, false);
    if (to === 'CANCELLED') {
      await releaseRider(db, order, true);
      if (order.payment_status === 'PAID') {
        await db.query(`UPDATE orders SET payment_status='REFUND_PENDING' WHERE id=$1`, [orderId]);
      }
    }
    await addEvent(db, orderId, to, user.id);
  });
  await syncOrder(orderId);
  if (to === 'READY') await enqueueDispatch(orderId);
  return orderJson(await findOrder(orderId));
}

export async function orderDetails(user: User, orderId: string) {
  const order = await findOrder(orderId);
  assertCanSee(user, order);
  const events = await pool.query('SELECT event, at FROM order_events WHERE order_id=$1 ORDER BY id', [orderId]);
  const live = await snapshot(orderId);
  return { ...orderJson(order), eta_minutes: live?.eta_minutes ?? null, timeline: events.rows };
}
