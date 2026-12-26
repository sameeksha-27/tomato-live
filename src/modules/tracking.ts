// Live tracking over Server-Sent Events. Redis pub/sub carries events between instances.
import type { Response } from 'express';
import { pool } from '../db.js';
import { redis, subscriber } from '../redis.js';
import { distanceKm, type Point } from '../geo.js';
import { riderLocation } from './locations.js';

const PREP_MINUTES = 15;
const ROAD_FACTOR = 1.3; // roads are longer than a straight line

type TrackInfo = {
  status: string; riderId: string | null; pickup: Point; drop: Point;
  placedAt: number; otherOrders: number;
};

const minutes = (a: Point, b: Point, kmph: number) => ((distanceKm(a, b) * ROAD_FACTOR) / kmph) * 60;

export function estimateEta(info: TrackInfo, rider: (Point & { speed: number }) | null): number | null {
  if (info.status === 'DELIVERED' || info.status === 'CANCELLED') return null;
  const speed = rider?.speed ?? 20;
  const stopDelay = info.otherOrders * 4; // a batched order adds one more stop
  if (info.status === 'PICKED_UP') {
    return Math.ceil(minutes(rider ?? info.pickup, info.drop, speed) + stopDelay);
  }
  const prepLeft = info.status === 'READY' ? 0 : Math.max(2, PREP_MINUTES - (Date.now() - info.placedAt) / 60_000);
  const toRestaurant = rider ? minutes(rider, info.pickup, speed) : 6;
  return Math.ceil(Math.max(prepLeft, toRestaurant) + minutes(info.pickup, info.drop, speed) + stopDelay);
}

async function loadInfo(orderId: string): Promise<TrackInfo | null> {
  const cached = await redis.get(`track:${orderId}`);
  return cached ? JSON.parse(cached) : syncOrder(orderId, false);
}

/**
 * Call after every committed change to an order. Copies what tracking needs into Redis
 * (so pings never query the database) and tells subscribers about the change.
 */
export async function syncOrder(orderId: string, announce = true): Promise<TrackInfo | null> {
  const { rows } = await pool.query(
    `SELECT o.*, (SELECT count(*) FROM orders x WHERE x.rider_id = o.rider_id AND x.id <> o.id
        AND x.status IN ('ACCEPTED','READY','PICKED_UP'))::int AS others FROM orders o WHERE id = $1`, [orderId]);
  const o = rows[0];
  if (!o) return null;
  const info: TrackInfo = {
    status: o.status, riderId: o.rider_id,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng },
    placedAt: o.created_at.getTime(), otherOrders: o.others,
  };
  const finished = o.status === 'DELIVERED' || o.status === 'CANCELLED';
  await redis.set(`track:${orderId}`, JSON.stringify(info), 'EX', 86_400);
  if (o.rider_id) {
    if (finished) await redis.srem(`rider:orders:${o.rider_id}`, orderId);
    else await redis.sadd(`rider:orders:${o.rider_id}`, orderId);
  }
  if (announce) await publish(orderId, 'status', await snapshot(orderId, info));
  return info;
}

export async function snapshot(orderId: string, known?: TrackInfo) {
  const info = known ?? (await loadInfo(orderId));
  if (!info) return null;
  const rider = info.riderId ? await riderLocation(info.riderId) : null;
  return {
    order_id: orderId, status: info.status, rider_id: info.riderId,
    rider_location: rider && { lat: rider.lat, lng: rider.lng, at: new Date(rider.at).toISOString() },
    eta_minutes: estimateEta(info, rider),
  };
}

/** Called on every ping: push the new position to every order this rider is carrying. */
export async function publishRiderLocation(riderId: string) {
  for (const orderId of await redis.smembers(`rider:orders:${riderId}`)) {
    const data = await snapshot(orderId);
    if (data) await publish(orderId, 'location', data);
  }
}

const publish = (orderId: string, type: string, data: unknown) =>
  redis.publish(`events:${orderId}`, JSON.stringify({ type, data }));

// --- SSE connections held by this process ---
const clients = new Map<string, Set<Response>>();
const send = (res: Response, type: string, data: unknown) =>
  res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);

subscriber.on('message', (channel: string, message: string) => {
  const { type, data } = JSON.parse(message);
  for (const res of clients.get(channel.slice('events:'.length)) ?? []) send(res, type, data);
});

export async function openStream(orderId: string, res: Response) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  const isFirst = !clients.has(orderId);
  const set = clients.get(orderId) ?? new Set<Response>();
  clients.set(orderId, set.add(res));
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
  res.on('close', () => {
    clearInterval(heartbeat);
    set.delete(res);
    if (!set.size && clients.get(orderId) === set) {
      clients.delete(orderId);
      void subscriber.unsubscribe(`events:${orderId}`);
    }
  });
  if (isFirst) await subscriber.subscribe(`events:${orderId}`);
  send(res, 'snapshot', await snapshot(orderId)); // a reconnecting client is never stale
}

export function closeStreams() {
  for (const set of clients.values()) for (const res of set) res.end();
}

/** Redis is only a cache. After a Redis restart, rebuild it from PostgreSQL. */
export async function rebuildCache() {
  const { rows } = await pool.query(
    `SELECT id FROM orders WHERE rider_id IS NOT NULL AND status IN ('ACCEPTED','READY','PICKED_UP')`);
  for (const row of rows) await syncOrder(row.id, false);
}
