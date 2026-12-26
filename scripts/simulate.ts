// Creates 100 moving riders and 200 orders through the public API, then checks the guarantees.
//   BASE_URL=https://your-app.onrender.com npm run simulate
import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const RIDERS = Number(process.env.RIDERS ?? 100);
const ORDERS = Number(process.env.ORDERS ?? 200);
const PLACE_SECONDS = Number(process.env.PLACE_SECONDS ?? 60);
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const CENTER = { lat: 17.385, lng: 78.4867 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failedRequests = 0;

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  if (res.status >= 500 || res.status === 429) failedRequests++;
  return { status: res.status, body: (await res.json()) as any };
}
const spot = () => ({ lat: CENTER.lat + (Math.random() - 0.5) * 0.03, lng: CENTER.lng + (Math.random() - 0.5) * 0.03 });

const { body: actors, status } = await call('POST', '/api/eval/actors', undefined,
  { riders: RIDERS, restaurants: 20, customers: 50, near: CENTER, rider_capacity: 2 });
if (status !== 201) throw new Error(`Could not create actors (is ENABLE_EVAL=true?): ${JSON.stringify(actors)}`);

type Order = { id: string; restaurant: any; riders: Set<string>; done: boolean };
const orders = new Map<string, Order>();
let running = true;
let maxCarried = 0;

async function placeOrder(i: number) {
  const restaurant = actors.restaurants[i % actors.restaurants.length];
  const customer = actors.customers[i % actors.customers.length];
  const { body } = await call('POST', '/api/orders', customer.token,
    { restaurant_id: restaurant.id, total: 299, drop: spot() }, { 'Idempotency-Key': randomUUID() });
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: body.id, amount: body.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  await call('POST', '/api/payments/webhook', undefined, raw, { 'X-Signature': `t=${t},v1=${v1}` });
  orders.set(body.id, { id: body.id, restaurant, riders: new Set(), done: false });
  await call('POST', `/api/orders/${body.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  await call('POST', `/api/orders/${body.id}/status`, restaurant.token, { status: 'READY' });
}

async function rideAround(rider: any) {
  const at = spot();
  const carrying: { id: string; since: number }[] = [];
  let lastPing = 0;
  await sleep(Math.random() * 2000);
  while (running) {
    if (Date.now() - lastPing >= 5000) {
      at.lat += (Math.random() - 0.5) * 0.001;
      at.lng += (Math.random() - 0.5) * 0.001;
      await call('POST', `/api/riders/${rider.id}/location`, rider.token, at);
      lastPing = Date.now();
    }
    const { body } = await call('GET', `/api/riders/${rider.id}/offers`, rider.token);
    for (const offer of body.offers ?? []) {
      if (Math.random() < 0.05) continue; // ignore some offers
      const res = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
      if (res.status !== 200) continue;
      carrying.push({ id: offer.order_id, since: Date.now() });
      orders.get(offer.order_id)?.riders.add(rider.id);
      maxCarried = Math.max(maxCarried, carrying.length);
    }
    const oldest = carrying[0];
    if (oldest && Date.now() - oldest.since > 8000) {
      await call('POST', `/api/orders/${oldest.id}/status`, rider.token, { status: 'PICKED_UP' });
      // Remove before reporting delivery, so our own count is never higher than the server's.
      carrying.shift();
      await call('POST', `/api/orders/${oldest.id}/status`, rider.token, { status: 'DELIVERED' });
      const order = orders.get(oldest.id);
      if (order) order.done = true;
    }
    await sleep(2000);
  }
}

const started = Date.now();
const riding = Promise.all(actors.riders.map(rideAround));
await sleep(5000);
const placing: Promise<void>[] = [];
for (let i = 0; i < ORDERS; i++) {
  placing.push(placeOrder(i));
  await sleep((PLACE_SECONDS * 1000) / ORDERS);
}
await Promise.all(placing);
while (Date.now() - started < 240_000 && [...orders.values()].some((o) => !o.done)) await sleep(2000);
running = false;
await riding;

const all = [...orders.values()];
const proof = (await call('GET', '/api/ops/invariants')).body;
const report = {
  orders: all.length,
  delivered: all.filter((o) => o.done).length,
  double_assignments: all.filter((o) => o.riders.size > 1).length,
  max_orders_on_one_rider: maxCarried,
  failed_requests: failedRequests,
  seconds: Math.round((Date.now() - started) / 1000),
  server_invariants: proof,
};
console.log(JSON.stringify(report, null, 2));
process.exit(report.double_assignments === 0 && maxCarried <= 2 && proof.healthy ? 0 : 1);
