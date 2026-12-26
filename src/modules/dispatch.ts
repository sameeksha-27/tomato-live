/**
 * Dispatch: find a rider for a READY order.
 *
 * Why two riders can never get one order:
 *   1. every change locks the order row first (SELECT ... FOR UPDATE)
 *   2. unique indexes allow only one PENDING and one ACCEPTED offer per order
 * Why a rider can never exceed capacity:
 *   1. a slot is reserved with one conditional UPDATE
 *   2. a CHECK constraint backs it up
 * Lock order is always order -> offer -> rider, so transactions do not deadlock.
 */
import type pg from 'pg';
import { pool, tx, newId } from '../db.js';
import { config } from '../config.js';
import { AppError, conflict, notFound } from '../errors.js';
import { distanceKm } from '../geo.js';
import { nearbyRiders, onlineCount } from './locations.js';
import { syncOrder } from './tracking.js';
import { enqueueDispatch, enqueueExpiry } from '../queue.js';

export const addEvent = (db: pg.PoolClient, orderId: string, event: string, actor: string) =>
  db.query('INSERT INTO order_events (order_id, event, actor) VALUES ($1,$2,$3)', [orderId, event, actor]);

/** Bonus: surge means many orders are waiting compared to online riders. */
export async function surgeState(isDemo = false) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS waiting FROM orders WHERE status='READY' AND rider_id IS NULL AND is_demo=$1`, [isDemo]);
  const online = await onlineCount();
  const ratio = rows[0].waiting / Math.max(online, 1);
  return { waiting_orders: rows[0].waiting, online_riders: online, ratio: Number(ratio.toFixed(2)), surge: ratio >= config.surgeRatio };
}

/** Nearest first. Bonus: a rider already collecting from the same restaurant gets a small head start. */
async function rankRiders(db: pg.PoolClient, order: any, surge: boolean) {
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const waitedSec = (Date.now() - order.ready_at.getTime()) / 1000;
  const radius = surge || waitedSec > 60 ? config.surgeRadiusKm : config.radiusKm;
  const near = await nearbyRiders(pickup, radius);
  if (!near.length) return [];
  const ids = near.map((r) => r.id);

  const eligible = await db.query(
    `SELECT r.id FROM riders r JOIN users u ON u.id = r.id
     WHERE r.id = ANY($1) AND u.is_demo = $2 AND r.active_orders + r.reserved < r.capacity
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.rider_id = r.id AND f.order_id = $3
                       AND f.created_at > now() - make_interval(secs => $4))`,
    [ids, order.is_demo, order.id, config.reofferCooldownSec]);
  const free = new Set(eligible.rows.map((r) => r.id));

  const batchable = await db.query(
    `SELECT rider_id, drop_lat, drop_lng FROM orders
     WHERE rider_id = ANY($1) AND restaurant_id = $2 AND status IN ('ACCEPTED','READY')`,
    [ids, order.restaurant_id]);
  const sameRoute = new Set(batchable.rows
    .filter((o) => distanceKm({ lat: o.drop_lat, lng: o.drop_lng }, { lat: order.drop_lat, lng: order.drop_lng }) <= config.batchDropKm)
    .map((o) => o.rider_id));
  const bonusKm = surge ? 1.5 : 0.5;

  return near
    .filter((r) => free.has(r.id))
    .sort((a, b) => (a.km - (sameRoute.has(a.id) ? bonusKm : 0)) - (b.km - (sameRoute.has(b.id) ? bonusKm : 0)));
}

/** One dispatch attempt. Safe to run many times in parallel for the same order. */
export async function dispatchOrder(orderId: string) {
  const info = await pool.query('SELECT is_demo FROM orders WHERE id=$1', [orderId]);
  if (!info.rows[0]) return null;
  const { surge } = await surgeState(info.rows[0].is_demo);

  const offer = await tx(async (db) => {
    const { rows } = await db.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    const order = rows[0];
    if (!order || order.status !== 'READY' || order.rider_id) return null;
    const live = await db.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'`, [orderId]);
    if (live.rowCount) return null;

    for (const candidate of await rankRiders(db, order, surge)) {
      // Atomic reservation: succeeds only if the rider still has a free slot right now.
      const reserved = await db.query(
        'UPDATE riders SET reserved = reserved + 1 WHERE id=$1 AND active_orders + reserved < capacity', [candidate.id]);
      if (!reserved.rowCount) continue;
      const id = newId('off');
      await db.query(
        `INSERT INTO offers (id, order_id, rider_id, expires_at)
         VALUES ($1,$2,$3, clock_timestamp() + make_interval(secs => $4))`,
        [id, orderId, candidate.id, config.offerTimeoutSec]);
      await addEvent(db, orderId, 'OFFERED', candidate.id);
      return { id, riderId: candidate.id };
    }
    return null; // nobody free: the sweeper will try again
  });

  if (offer) await enqueueExpiry(offer.id, config.offerTimeoutSec * 1000 + 100);
  return offer;
}

/** Locks the order first, then the offer, to keep one lock order everywhere. */
async function lockOffer(db: pg.PoolClient, offerId: string) {
  const found = await db.query('SELECT order_id FROM offers WHERE id=$1', [offerId]);
  if (!found.rows[0]) return null;
  const order = (await db.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [found.rows[0].order_id])).rows[0];
  const offer = (await db.query(
    'SELECT *, expires_at <= clock_timestamp() AS late FROM offers WHERE id=$1 FOR UPDATE', [offerId])).rows[0];
  return { order, offer };
}

async function closeOffer(db: pg.PoolClient, offer: any, status: 'EXPIRED' | 'REJECTED') {
  await db.query('UPDATE offers SET status=$2 WHERE id=$1', [offer.id, status]);
  await db.query('UPDATE riders SET reserved = reserved - 1 WHERE id=$1', [offer.rider_id]);
  await addEvent(db, offer.order_id, `OFFER_${status}`, offer.rider_id);
}

export async function expireOffer(offerId: string) {
  const orderId = await tx(async (db) => {
    const locked = await lockOffer(db, offerId);
    if (!locked || locked.offer.status !== 'PENDING' || !locked.offer.late) return null;
    await closeOffer(db, locked.offer, 'EXPIRED');
    return locked.offer.order_id as string;
  });
  if (orderId) await enqueueDispatch(orderId); // move to the next rider
}

export async function rejectOffer(offerId: string, riderId: string) {
  const orderId = await tx(async (db) => {
    const locked = await lockOffer(db, offerId);
    if (!locked || locked.offer.rider_id !== riderId) throw notFound('Offer');
    if (locked.offer.status !== 'PENDING') throw conflict('OFFER_CLOSED', 'This offer is already closed');
    await closeOffer(db, locked.offer, 'REJECTED');
    return locked.offer.order_id as string;
  });
  await enqueueDispatch(orderId);
}

export async function acceptOffer(offerId: string, riderId: string) {
  // Errors are returned (not thrown) so that expiring a late offer still commits.
  const result = await tx(async (db) => {
    const locked = await lockOffer(db, offerId);
    if (!locked || locked.offer.rider_id !== riderId) return notFound('Offer');
    const { order, offer } = locked;
    // Accepting twice (network retry) is harmless.
    if (offer.status === 'ACCEPTED' && order.rider_id === riderId) return { orderId: order.id as string };
    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.late)) {
      if (offer.status === 'PENDING') await closeOffer(db, offer, 'EXPIRED');
      return { error: new AppError(409, 'OFFER_EXPIRED', 'You accepted too late, the offer has expired'), retry: order.id as string };
    }
    if (offer.status !== 'PENDING' || order.status !== 'READY' || order.rider_id) {
      return conflict('OFFER_CLOSED', 'This offer is no longer available');
    }
    await db.query(`UPDATE offers SET status='ACCEPTED' WHERE id=$1`, [offerId]);
    await db.query('UPDATE riders SET reserved = reserved - 1, active_orders = active_orders + 1 WHERE id=$1', [riderId]);
    // Two orders from one restaurant on one rider share a batch_id.
    const mate = (await db.query(
      `SELECT id, batch_id FROM orders WHERE rider_id=$1 AND restaurant_id=$2 AND status='READY' LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [riderId, order.restaurant_id])).rows[0];
    const batchId = mate ? (mate.batch_id ?? newId('batch')) : null;
    if (mate) await db.query('UPDATE orders SET batch_id=$2 WHERE id=$1', [mate.id, batchId]);
    await db.query('UPDATE orders SET rider_id=$2, batch_id=$3, assigned_at=clock_timestamp() WHERE id=$1',
      [order.id, riderId, batchId]);
    await addEvent(db, order.id, 'RIDER_ASSIGNED', riderId);
    return { orderId: order.id as string };
  });
  if (result instanceof AppError) throw result;
  if ('error' in result) {
    await enqueueDispatch(result.retry!); // offer it to the next rider now
    throw result.error;
  }
  await syncOrder(result.orderId);
  return result.orderId;
}

export async function pendingOffers(riderId: string) {
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id, expires_at FROM offers
     WHERE rider_id=$1 AND status='PENDING' AND expires_at > now() ORDER BY created_at`, [riderId]);
  return rows;
}

async function sweepWaitingOrders() {
  const { rows } = await pool.query(
    `SELECT id FROM orders o WHERE status='READY' AND rider_id IS NULL
       AND ready_at > now() - make_interval(mins => $1)
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING')
     ORDER BY ready_at LIMIT 200`, [config.maxDispatchWaitMin]); // oldest first
  await Promise.all(rows.map((r) => enqueueDispatch(r.id)));
}

/** Safety net: recovers from lost jobs, worker crashes and Redis restarts. */
export async function sweep() {
  const late = await pool.query(`SELECT id FROM offers WHERE status='PENDING' AND expires_at <= now() LIMIT 500`);
  for (const row of late.rows) await expireOffer(row.id);
  await sweepWaitingOrders();
}
