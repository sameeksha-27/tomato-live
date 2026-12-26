import { pool } from '../db.js';
import { redis } from '../redis.js';

/** Live proof of correctness. Every number here must always be 0. */
export async function invariants() {
  const { rows } = await pool.query(`
    SELECT
      (SELECT count(*) FROM (SELECT order_id FROM offers WHERE status='ACCEPTED'
          GROUP BY order_id HAVING count(*) > 1) a)::int AS orders_with_two_riders,
      (SELECT count(*) FROM riders WHERE active_orders + reserved > capacity)::int AS riders_over_capacity,
      (SELECT count(*) FROM riders r WHERE active_orders <> (SELECT count(*) FROM orders o
          WHERE o.rider_id=r.id AND o.status IN ('ACCEPTED','READY','PICKED_UP')))::int AS rider_counter_mismatch,
      (SELECT count(*) FROM riders r WHERE reserved <> (SELECT count(*) FROM offers f
          WHERE f.rider_id=r.id AND f.status='PENDING'))::int AS reservation_mismatch,
      (SELECT count(*) FROM offers WHERE status='ACCEPTED')::int AS assignments_checked`);
  const { assignments_checked, ...violations } = rows[0];
  return { healthy: Object.values(violations).every((v) => v === 0), assignments_checked, violations };
}

/** Public data for the demo map. Only demo actors are exposed. */
export async function demoBoard() {
  const riders = await pool.query(`SELECT r.id, r.active_orders, r.capacity FROM riders r JOIN users u USING (id)
    WHERE u.is_demo AND u.created_at > now() - interval '5 minutes'`);
  const orders = await pool.query(`SELECT id, status, rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng, batch_id
    FROM orders WHERE is_demo AND created_at > now() - interval '5 minutes'`);
  const events = await pool.query(`SELECT e.event, e.order_id, e.at FROM order_events e
    JOIN orders o ON o.id=e.order_id WHERE o.is_demo ORDER BY e.id DESC LIMIT 12`);
  const pipeline = redis.pipeline();
  for (const r of riders.rows) pipeline.hmget(`rider:loc:${r.id}`, 'lat', 'lng');
  const locations = (await pipeline.exec()) ?? [];
  return {
    riders: riders.rows.map((r, i) => {
      const [lat, lng] = (locations[i]?.[1] ?? []) as string[];
      return { ...r, lat: Number(lat), lng: Number(lng) };
    }).filter((r) => r.lat),
    orders: orders.rows,
    events: events.rows,
    proof: await invariants(),
  };
}
