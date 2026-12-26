// Rider locations live only in Redis. A ping never touches PostgreSQL,
// which is why location writes scale.
import { redis } from '../redis.js';
import { config } from '../config.js';
import type { Point } from '../geo.js';

const GEO = 'riders:geo'; // GEO set: where each rider is
const SEEN = 'riders:seen'; // sorted set: when each rider last pinged

export async function saveLocation(riderId: string, p: Point) {
  const key = `rider:loc:${riderId}`;
  const now = Date.now();
  const old = await redis.hgetall(key);

  // Smooth the rider's speed so the ETA does not jump around.
  let speed = Number(old.speed ?? 20);
  const hours = (now - Number(old.at ?? now)) / 3_600_000;
  if (old.lat && hours > 1 / 3600) {
    const km = Math.hypot(p.lat - Number(old.lat), (p.lng - Number(old.lng)) * Math.cos((p.lat * Math.PI) / 180)) * 111;
    speed = 0.7 * speed + 0.3 * Math.min(40, Math.max(10, km / hours));
  }

  await redis.pipeline()
    .geoadd(GEO, p.lng, p.lat, riderId)
    .zadd(SEEN, now, riderId)
    .hset(key, { lat: p.lat, lng: p.lng, at: now, speed: speed.toFixed(1) })
    .expire(key, 3600)
    .exec();
  return { lat: p.lat, lng: p.lng, speed, at: now };
}

export async function riderLocation(riderId: string) {
  const data = await redis.hgetall(`rider:loc:${riderId}`);
  if (!data.lat) return null;
  return { lat: Number(data.lat), lng: Number(data.lng), speed: Number(data.speed), at: Number(data.at) };
}

export const isOnline = (at: number) => Date.now() - at < config.riderOfflineSec * 1000;

/** Online riders within radius, nearest first. */
export async function nearbyRiders(p: Point, radiusKm: number, max = 200) {
  const found = (await redis.geosearch(GEO, 'FROMLONLAT', p.lng, p.lat,
    'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', max, 'WITHDIST')) as [string, string][];
  if (!found.length) return [];
  const seen = await redis.zmscore(SEEN, ...found.map(([id]) => id));
  return found
    .map(([id, km], i) => ({ id, km: Number(km), seen: Number(seen[i] ?? 0) }))
    .filter((r) => isOnline(r.seen));
}

export const onlineCount = () => redis.zcount(SEEN, Date.now() - config.riderOfflineSec * 1000, '+inf');

/** Removes riders who have been silent too long. */
export async function dropOfflineRiders() {
  const stale = await redis.zrangebyscore(SEEN, '-inf', Date.now() - config.riderOfflineSec * 1000, 'LIMIT', 0, 1000);
  if (stale.length) await redis.multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
}
