import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import { tx } from '../db.js';
import { AppError, badRequest, notFound } from '../errors.js';
import { parse } from '../validate.js';
import { addEvent } from './dispatch.js';
import { syncOrder } from './tracking.js';

const hmac = (t: number, raw: Buffer | string) =>
  createHmac('sha256', config.webhookSecret).update(`${t}.`).update(raw).digest('hex');

export function sign(raw: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${hmac(t, raw)}`;
}

export function verifySignature(header: string | undefined, raw: Buffer) {
  const match = /^t=(\d+),\s*v1=([a-f0-9]{64})$/i.exec(header ?? '');
  if (!match) throw new AppError(401, 'INVALID_SIGNATURE', 'Missing or badly formed X-Signature');
  const t = Number(match[1]);
  // Constant-time comparison, so an attacker cannot guess the signature byte by byte.
  if (!timingSafeEqual(Buffer.from(hmac(t, raw), 'hex'), Buffer.from(match[2], 'hex'))) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Signature does not match');
  }
  if (Math.abs(Date.now() / 1000 - t) > config.webhookToleranceSec) {
    throw new AppError(401, 'STALE_SIGNATURE', 'Signature is too old (possible replay)');
  }
}

const eventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string(),
  data: z.object({ order_id: z.string(), amount: z.number() }),
});

export async function handleWebhook(header: string | undefined, raw: Buffer) {
  verifySignature(header, raw);
  let json: unknown;
  try { json = JSON.parse(raw.toString()); } catch { throw badRequest('Body is not valid JSON'); }
  const event = parse(eventSchema, json);
  if (event.type !== 'payment.succeeded') return { received: true, ignored: true };

  const duplicate = await tx(async (db) => {
    // The primary key makes a repeated event a no-op, even if both arrive together.
    const fresh = await db.query('INSERT INTO webhook_events (id) VALUES ($1) ON CONFLICT DO NOTHING', [event.id]);
    if (!fresh.rowCount) return true;
    const order = (await db.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [event.data.order_id])).rows[0];
    if (!order) throw notFound('Order');
    if (Math.round(Number(order.total) * 100) !== Math.round(event.data.amount * 100)) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Paid amount does not match the order total');
    }
    if (order.payment_status === 'PENDING') {
      const next = order.status === 'CANCELLED' ? 'REFUND_PENDING' : 'PAID';
      await db.query('UPDATE orders SET payment_status=$2 WHERE id=$1', [order.id, next]);
      await addEvent(db, order.id, `PAYMENT_${next}`, 'payment-provider');
    }
    return false;
  });
  if (!duplicate) await syncOrder(event.data.order_id);
  return { received: true, duplicate };
}

/** Mock payment provider: builds a signed event and sends it through the real checks. */
export async function mockPay(orderId: string, amount: number) {
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return handleWebhook(sign(raw), Buffer.from(raw));
}
