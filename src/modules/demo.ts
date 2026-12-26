// One-click live demo: fake riders and orders run through the real services.
import { randomUUID } from 'node:crypto';
import { pool } from '../db.js';
import { redis } from '../redis.js';
import { log } from '../log.js';
import type { Point } from '../geo.js';
import { createActors } from './actors.js';
import { saveLocation } from './locations.js';
import { publishRiderLocation } from './tracking.js';
import { createOrder, changeStatus } from './orders.js';
import { mockPay } from './payments.js';
import { acceptOffer, pendingOffers } from './dispatch.js';

export const DEMO_CENTER = { lat: 26.9124, lng: 75.7873 };
const SECONDS = 150;

export async function startDemo() {
  const started = await redis.set('demo:running', '1', 'EX', SECONDS + 5, 'NX');
  if (started) void run().catch((err) => log.error({ err }, 'demo failed'));
  return { running: true, started_now: !!started, seconds: SECONDS };
}

async function run() {
  const actors = await createActors({ riders: 14, restaurants: 5, customers: 12, near: DEMO_CENTER, rider_capacity: 2 }, true);
  const spot = (): Point => ({
    lat: DEMO_CENTER.lat + (Math.random() - 0.5) * 0.04,
    lng: DEMO_CENTER.lng + (Math.random() - 0.5) * 0.04,
  });
  const riders = actors.riders.map((r) => ({ id: r.id, at: spot() }));
  const open = new Set<string>();

  for (let second = 0; second < SECONDS; second += 2) {
    if (second % 6 === 0 && second < SECONDS - 60) {
      const customer = actors.customers[(second / 6) % actors.customers.length];
      const restaurant = actors.restaurants[Math.floor(Math.random() * actors.restaurants.length)];
      const user = { id: customer.id, role: 'customer' as const };
      const { order } = await createOrder(user, randomUUID(),
        { restaurant_id: restaurant.id, total: 249, drop: spot() }, true);
      await mockPay(order.id, order.total);
      const owner = { id: restaurant.id, role: 'restaurant' as const };
      await changeStatus(owner, order.id, 'ACCEPTED');
      await changeStatus(owner, order.id, 'READY');
      open.add(order.id);
    }

    for (const rider of riders) {
      const user = { id: rider.id, role: 'rider' as const };
      // 1 in 5 offers is ignored on purpose, to show the timeout and re-offer.
      for (const offer of await pendingOffers(rider.id)) {
        if (parseInt(offer.offer_id.slice(-1), 16) % 5 !== 0) await acceptOffer(offer.offer_id, rider.id).catch(() => {});
      }
      const { rows } = await pool.query(
        `SELECT * FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP') ORDER BY status DESC, assigned_at LIMIT 1`,
        [rider.id]);
      const job = rows[0];
      if (job) {
        const target = job.status === 'READY'
          ? { lat: job.pickup_lat, lng: job.pickup_lng } : { lat: job.drop_lat, lng: job.drop_lng };
        const dLat = target.lat - rider.at.lat;
        const dLng = target.lng - rider.at.lng;
        const step = Math.min(1, 0.002 / (Math.hypot(dLat, dLng) || 1));
        rider.at = { lat: rider.at.lat + dLat * step, lng: rider.at.lng + dLng * step };
        if (step === 1) {
          await changeStatus(user, job.id, job.status === 'READY' ? 'PICKED_UP' : 'DELIVERED');
          if (job.status === 'PICKED_UP') open.delete(job.id);
        }
      }
      await saveLocation(rider.id, rider.at);
      await publishRiderLocation(rider.id);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  const admin = { id: 'demo', role: 'admin' as const };
  for (const id of open) await changeStatus(admin, id, 'CANCELLED').catch(() => {});
}
