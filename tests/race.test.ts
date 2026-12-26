// Integration tests against a real PostgreSQL and Redis.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1';
process.env.OFFER_TIMEOUT_SECONDS = '3';
process.env.SWEEP_INTERVAL_MS = '300';
process.env.ENABLE_EVAL = 'true';
process.env.LOG_LEVEL = 'silent';
delete process.env.ANTHROPIC_API_KEY;

let base = '';
let app: Awaited<ReturnType<typeof import('../src/runtime.js')['start']>>;
let db: typeof import('../src/db.js');
let redisModule: typeof import('../src/redis.js');
let dispatch: typeof import('../src/modules/dispatch.js');
let payments: typeof import('../src/modules/payments.js');

before(async () => {
  db = await import('../src/db.js');
  redisModule = await import('../src/redis.js');
  dispatch = await import('../src/modules/dispatch.js');
  payments = await import('../src/modules/payments.js');
  await db.pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await redisModule.redis.flushdb();
  app = await (await import('../src/runtime.js')).start(0);
  base = `http://localhost:${(app.server.address() as { port: number }).port}/api`;
});
after(() => app.stop());

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

let area = 0;
/** Every test works in its own area, so tests never steal each other's riders. */
async function world(riders: number, capacity = 2) {
  const near = { lat: 10 + area++, lng: 70 };
  const { body } = await call('POST', '/eval/actors', undefined,
    { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity });
  const ping = (r: any, offset = 0) =>
    call('POST', `/riders/${r.id}/location`, r.token, { lat: near.lat + offset, lng: near.lng });
  return { ...body, near, ping, restaurant: body.restaurants[0], customer: body.customers[0] };
}

const place = (w: any, key: string = randomUUID()) =>
  call('POST', '/orders', w.customer.token, { restaurant_id: w.restaurant.id, total: 200 }, { 'Idempotency-Key': key });
const status = (token: string, orderId: string, to: string) =>
  call('POST', `/orders/${orderId}/status`, token, { status: to });

async function readyOrder(w: any) {
  const { body: order } = await place(w);
  await payments.mockPay(order.id, order.total);
  await status(w.restaurant.token, order.id, 'ACCEPTED');
  await status(w.restaurant.token, order.id, 'READY');
  return order;
}

async function waitFor<T>(fn: () => Promise<T>, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out');
}
const offersOf = async (r: any) => (await call('GET', `/riders/${r.id}/offers`, r.token)).body.offers;

test('20 parallel requests with one Idempotency-Key create one order', async () => {
  const w = await world(0);
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 20 }, () => place(w, key)));
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  assert.equal(results.filter((r) => r.status === 201).length, 1);
});

test('illegal transitions and unpaid orders are rejected', async () => {
  const w = await world(0);
  const { body: order } = await place(w);
  assert.equal((await status(w.restaurant.token, order.id, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await status(w.restaurant.token, order.id, 'DELIVERED')).body.error.code, 'ILLEGAL_TRANSITION');
  assert.equal((await status(w.customer.token, order.id, 'ACCEPTED')).status, 403);
});

test('webhook: forged, stale, wrong amount and replayed events', async () => {
  const w = await world(0);
  const { body: order } = await place(w);
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 200 } });
  const send = (signature: string, body = raw) => call('POST', '/payments/webhook', undefined, body, { 'X-Signature': signature });

  assert.equal((await send(`t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`)).status, 401);
  assert.equal((await send(payments.sign(raw, Math.floor(Date.now() / 1000) - 3600))).body.error.code, 'STALE_SIGNATURE');
  const cheap = raw.replace('"amount":200', '"amount":1');
  assert.equal((await send(payments.sign(cheap), cheap)).status, 422);
  const [a, b] = await Promise.all([send(payments.sign(raw)), send(payments.sign(raw))]);
  assert.deepEqual([a.body.duplicate, b.body.duplicate].sort(), [false, true]);
});

test('parallel dispatch of one order creates exactly one offer', async () => {
  const w = await world(5);
  const order = await readyOrder(w); // no rider has pinged yet, so nothing is offered
  await Promise.all(w.riders.map((r: any) => w.ping(r)));
  await Promise.all(Array.from({ length: 30 }, () => dispatch.dispatchOrder(order.id)));
  const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM offers WHERE order_id=$1 AND status='PENDING'`, [order.id]);
  assert.equal(rows[0].n, 1);
});

test('12 orders, 3 riders of capacity 2: never more than 6 assigned', async () => {
  const w = await world(3, 2);
  await Promise.all(w.riders.map((r: any) => w.ping(r)));
  const orders = await Promise.all(Array.from({ length: 12 }, () => readyOrder(w)));
  await waitFor(async () => {
    await Promise.all(w.riders.map(async (r: any) => {
      const offers = await offersOf(r);
      // accept each offer twice at the same moment, like a flaky network retry
      await Promise.all(offers.flatMap((o: any) => [0, 1].map(() =>
        call('POST', `/riders/${r.id}/offers/${o.offer_id}/accept`, r.token))));
    }));
    const { rows } = await db.pool.query('SELECT sum(active_orders)::int AS n FROM riders WHERE id = ANY($1)', [w.riders.map((r: any) => r.id)]);
    return rows[0].n === 6;
  });
  const { rows } = await db.pool.query('SELECT count(rider_id)::int AS n FROM orders WHERE id = ANY($1)', [orders.map((o) => o.id)]);
  assert.equal(rows[0].n, 6);
  assert.equal((await call('GET', '/ops/invariants')).body.healthy, true);
});

test('late accept is refused and the offer moves to the next rider', async () => {
  const w = await world(2);
  const [near, far] = w.riders;
  await w.ping(near, 0.001);
  await w.ping(far, 0.01);
  const order = await readyOrder(w);
  const [first] = await waitFor(async () => { const o = await offersOf(near); return o.length ? o : null; });
  const [second] = await waitFor(async () => { const o = await offersOf(far); return o.length ? o : null; });
  const late = await call('POST', `/riders/${near.id}/offers/${first.offer_id}/accept`, near.token);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  const ok = await call('POST', `/riders/${far.id}/offers/${second.offer_id}/accept`, far.token);
  assert.equal(ok.status, 200);
  assert.equal((await call('GET', `/orders/${order.id}`, w.customer.token)).body.rider_id, far.id);
});

test('a silent rider is treated as offline', async () => {
  const w = await world(1);
  await w.ping(w.riders[0]);
  await redisModule.redis.zadd('riders:seen', Date.now() - 61_000, w.riders[0].id);
  const order = await readyOrder(w);
  await dispatch.dispatchOrder(order.id);
  assert.deepEqual(await offersOf(w.riders[0]), []);
});

test('customer receives live location with ETA over SSE', async () => {
  const w = await world(1);
  const rider = w.riders[0];
  await w.ping(rider, 0.001);
  const order = await readyOrder(w);
  const [offer] = await waitFor(async () => { const o = await offersOf(rider); return o.length ? o : null; });
  await call('POST', `/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);

  const stop = new AbortController();
  const stream = await fetch(`${base}/orders/${order.id}/track?token=${w.customer.token}`, { signal: stop.signal });
  const reader = stream.body!.getReader();
  let text = '';
  const readUntil = async (marker: string) => {
    while (!text.includes(marker)) text += new TextDecoder().decode((await reader.read()).value);
  };
  await readUntil('event: snapshot');
  await w.ping(rider, 0.002);
  await readUntil('event: location');
  assert.match(text, /"eta_minutes":\d+/);
  stop.abort();
});

test('support answers from real data and hides other customers’ orders', async () => {
  const w = await world(0);
  const other = await world(0);
  const { body: order } = await place(w);
  const mine = await call('POST', '/support/ask', w.customer.token, { question: 'Where is my order?' });
  assert.match(mine.body.answer, /placed/i);
  assert.equal(mine.body.facts.delay_reason.code, 'PAYMENT_PENDING');
  const theirs = await call('POST', '/support/ask', other.customer.token, { question: 'status?', order_id: order.id });
  assert.equal(theirs.status, 404);
});

test('the grounding check rejects invented statuses', async () => {
  const { isGrounded } = await import('../src/modules/support.js');
  const facts = { status: 'ACCEPTED', rider_assigned: false, eta_minutes: 20, minutes_since_order: 5 } as any;
  assert.equal(isGrounded('Your food is being prepared, about 20 minutes to go.', facts), true);
  assert.equal(isGrounded('Your order is on the way!', facts), false);
  assert.equal(isGrounded('It will reach you in 3 minutes.', facts), false);
});

test('AI reply is used only when it matches the real data', async () => {
  const w = await world(0);
  await place(w);
  const { config } = await import('../src/config.js');
  const realFetch = globalThis.fetch;
  let modelText = '';
  globalThis.fetch = (async (url: any, init: any) => {
    if (!String(url).includes('api.anthropic.com')) return realFetch(url, init);
    const sent = JSON.parse(init.body);
    const content = sent.messages.length === 1
      ? [{ type: 'tool_use', id: 't1', name: 'get_order_status', input: {} }]
      : [{ type: 'text', text: modelText }];
    return new Response(JSON.stringify({ content }), { status: 200 });
  }) as typeof fetch;
  config.anthropicKey = 'test-key';
  try {
    const askIt = () => call('POST', '/support/ask', w.customer.token, { question: 'Where is my order?' });
    modelText = 'Your order is placed and we are waiting for your payment.';
    assert.equal((await askIt()).body.source, 'ai');
    modelText = 'Good news, your order is on the way!';
    assert.equal((await askIt()).body.source, 'rules');
  } finally {
    globalThis.fetch = realFetch;
    config.anthropicKey = undefined;
  }
});
