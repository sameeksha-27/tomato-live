// Dispatch runs here, in a background worker, never inside an HTTP request.
import { Queue, Worker } from 'bullmq';
import { queueConnection } from './redis.js';
import { log } from './log.js';

const NAME = 'dispatch';
let queue: Queue | undefined;
const getQueue = () => (queue ??= new Queue(NAME, {
  connection: queueConnection(),
  defaultJobOptions: { removeOnComplete: true, removeOnFail: 100, attempts: 3, backoff: { type: 'exponential', delay: 500 } },
}));

// A lost job is not fatal: the sweeper finds the order in PostgreSQL and queues it again.
export const enqueueDispatch = (orderId: string) =>
  getQueue().add('dispatch', { orderId }).catch((err) => log.error({ err }, 'enqueue failed'));

export const enqueueExpiry = (offerId: string, delayMs: number) =>
  getQueue().add('expire', { offerId }, { delay: delayMs }).catch((err) => log.error({ err }, 'enqueue failed'));

export function createWorker(handlers: Record<string, (data: any) => Promise<unknown>>) {
  const worker = new Worker(NAME, async (job) => { await handlers[job.name](job.data); },
    { connection: queueConnection(), concurrency: 10 });
  worker.on('failed', (job, err) => log.error({ job: job?.name, err: err.message }, 'job failed'));
  worker.on('error', (err) => log.error({ err: err.message }, 'worker error'));
  return worker;
}

export const closeQueue = async () => { await queue?.close(); queue = undefined; };
