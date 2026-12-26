import { start } from './runtime.js';
import { log } from './log.js';

const { server, stop } = await start();
log.info({ address: server.address() }, 'Tomato Live is running');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void stop().then(() => process.exit(0)); });
}
