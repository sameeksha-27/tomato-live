// The API docs shown at /docs. Request bodies are generated from the same zod schemas that validate them.
import { z } from 'zod';
import { orderSchema, statusSchema } from './modules/orders.js';
import { askSchema } from './modules/support.js';
import { actorsSchema } from './modules/actors.js';
import { pointSchema } from './validate.js';

type Extra = { body?: z.ZodType; open?: boolean; example?: unknown; headers?: string[]; description?: string };

function op(tag: string, summary: string, path: string, extra: Extra = {}) {
  const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ in: 'path', name: m[1], required: true, schema: { type: 'string' } }));
  const headers = (extra.headers ?? []).map((name) => ({ in: 'header', name, required: true, schema: { type: 'string' } }));
  return {
    tags: [tag], summary, description: extra.description,
    parameters: [...params, ...headers],
    ...(extra.open ? { security: [] } : {}),
    ...(extra.body && {
      requestBody: {
        required: true,
        content: { 'application/json': { schema: z.toJSONSchema(extra.body, { io: 'input' }), ...(extra.example ? { example: extra.example } : {}) } },
      },
    }),
    responses: { '2XX': { description: 'Success' }, '4XX': { description: 'Error: {"error":{"code","message","details","request_id"}}' } },
  };
}

const routes: [string, string, string, string, Extra?][] = [
  ['post', '/api/auth/register', 'Auth', 'Create a customer, restaurant or rider', { open: true, example: { name: 'Asha', email: 'asha@example.com', password: 'secret123', role: 'customer', location: { lat: 26.91, lng: 75.78 } } }],
  ['post', '/api/auth/login', 'Auth', 'Log in and get a JWT', { open: true, example: { email: 'asha@example.com', password: 'secret123' } }],
  ['post', '/api/orders', 'Orders', 'Place an order (idempotent)', { body: orderSchema, headers: ['Idempotency-Key'], example: { restaurant_id: 'restaurant_...', items: [{ name: 'Paneer roll', qty: 2, price: 120 }] } }],
  ['get', '/api/orders/{id}', 'Orders', 'Order with ETA and timeline'],
  ['post', '/api/orders/{id}/status', 'Orders', 'Move the order to the next status', { body: statusSchema }],
  ['get', '/api/orders/{id}/track', 'Tracking', 'Live updates (Server-Sent Events)', { description: 'Events: snapshot, status, location. Browsers may pass ?token=<jwt>.' }],
  ['post', '/api/riders/{id}/location', 'Riders', 'Location ping (every 5 seconds)', { body: pointSchema }],
  ['get', '/api/riders/{id}/offers', 'Riders', 'Pending offers'],
  ['post', '/api/riders/{id}/offers/{offerId}/accept', 'Riders', 'Accept an offer within 30 seconds'],
  ['post', '/api/riders/{id}/offers/{offerId}/reject', 'Riders', 'Reject an offer'],
  ['get', '/api/riders/{id}/route', 'Riders', 'Stop order for batched deliveries'],
  ['post', '/api/payments/webhook', 'Payments', 'Signed payment webhook', { open: true, headers: ['X-Signature'], description: 'X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "t.rawBody")>' }],
  ['post', '/api/payments/mock/pay', 'Payments', 'Mock provider: pay an order (for testing)', { example: { order_id: 'ord_...' } }],
  ['post', '/api/support/ask', 'Support', 'Ask where the order is or why it is late', { body: askSchema, example: { question: 'Where is my order?' } }],
  ['get', '/api/ops/delays', 'Operations', 'Delay reasons for open orders (admin)'],
  ['get', '/api/ops/surge', 'Operations', 'Current surge level (admin)'],
  ['get', '/api/ops/invariants', 'Operations', 'Live proof: no double assignment, no over capacity', { open: true }],
  ['post', '/api/eval/actors', 'Testing', 'Create test users (needs ENABLE_EVAL=true)', { open: true, body: actorsSchema, example: { riders: 3, restaurants: 1, customers: 1, near: { lat: 26.91, lng: 75.78 }, rider_capacity: 2 } }],
];

const paths: Record<string, Record<string, unknown>> = {};
for (const [method, path, tag, summary, extra] of routes) (paths[path] ??= {})[method] = op(tag, summary, path, extra);

export const openapi = {
  openapi: '3.1.0',
  info: { title: 'Tomato Live API', version: '1.0.0', description: 'Order dispatch and live tracking backend. Click Authorize and paste a JWT.' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  security: [{ bearer: [] }],
  paths,
};
