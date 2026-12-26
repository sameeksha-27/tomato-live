// Starts everything. One deployable, clear modules.
import type { Server } from 'node:http';
import { createApp } from './app.js';
import { config } from './config.js';
import { migrate, pool } from './db.js';
import { redis, subscriber } from './redis.js';
import { seedAdmin } from './auth.js';
import { createWorker, closeQueue } from './queue.js';
import { dispatchOrder, expireOffer, sweep } from './modules/dispatch.js';
import { dropOfflineRiders } from './modules/locations.js';
import { rebuildCache, closeStreams } from './modules/tracking.js';
import { log } from './log.js';

export async function start(port = config.port) {
  await migrate();
  await seedAdmin();
  await rebuildCache();

  const worker = createWorker({
    dispatch: ({ orderId }) => dispatchOrder(orderId),
    expire: ({ offerId }) => expireOffer(offerId),
  });

  let busy = false;
  const sweeper = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await sweep(); await dropOfflineRiders(); }
    catch (err) { log.error({ err }, 'sweep failed'); }
    finally { busy = false; }
  }, config.sweepMs);

  const server = await new Promise<Server>((resolve) => {
    const s = createApp().listen(port, () => resolve(s));
  });

  const stop = async () => {
    clearInterval(sweeper);
    closeStreams();
    await new Promise((resolve) => server.close(resolve));
    await worker.close();
    await closeQueue();
    await pool.end();
    redis.disconnect();
    subscriber.disconnect();
  };
  return { server, stop };
}
