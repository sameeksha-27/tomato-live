// PostgreSQL is the source of truth. Redis only holds data we can rebuild.
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
export type Db = pg.Pool | pg.PoolClient;

export const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`;

/** Runs fn inside one transaction. Any thrown error rolls everything back. */
export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name text NOT NULL,
  email text UNIQUE,
  password_hash text,
  lat double precision,
  lng double precision,
  is_demo boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- active = accepted orders, reserved = offers waiting for an answer.
CREATE TABLE IF NOT EXISTS riders (
  id text PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_orders int NOT NULL DEFAULT 0 CHECK (active_orders >= 0),
  reserved int NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  CONSTRAINT rider_capacity_limit CHECK (active_orders + reserved <= capacity)
);
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY,
  customer_id text NOT NULL REFERENCES users(id),
  restaurant_id text NOT NULL REFERENCES users(id),
  rider_id text REFERENCES riders(id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING','PAID','REFUND_PENDING')),
  total numeric(12,2) NOT NULL CHECK (total >= 0),
  items jsonb NOT NULL DEFAULT '[]',
  pickup_lat double precision NOT NULL,
  pickup_lng double precision NOT NULL,
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  batch_id text,
  is_demo boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  ready_at timestamptz,
  assigned_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz
);
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_by_customer ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_by_rider ON orders (rider_id);
CREATE TABLE IF NOT EXISTS order_events (
  id bigserial PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders(id),
  event text NOT NULL,
  actor text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS events_by_order ON order_events (order_id, id);
CREATE TABLE IF NOT EXISTS offers (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders(id),
  rider_id text NOT NULL REFERENCES riders(id),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- The database itself refuses two live offers, or two winners, for one order.
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_by_rider ON offers (rider_id, status);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id text NOT NULL,
  key text NOT NULL,
  request_hash text NOT NULL,
  order_id text NOT NULL,
  PRIMARY KEY (user_id, key)
);
CREATE TABLE IF NOT EXISTS webhook_events (
  id text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(72711)'); // only one instance migrates at a time
    await client.query(schema);
  } finally {
    await client.query('SELECT pg_advisory_unlock(72711)').catch(() => {});
    client.release();
  }
}
