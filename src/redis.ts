import { Redis } from 'ioredis';
import { config } from './config.js';
import { log } from './log.js';

const make = () => {
  const client = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  client.on('error', (err) => log.error({ err: err.message }, 'redis error'));
  return client;
};
export const redis = make();
export const subscriber = make(); // a subscribed connection cannot run other commands

export function queueConnection() {
  const url = new URL(config.redisUrl);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: decodeURIComponent(url.password) || undefined,
    db: Number(url.pathname.slice(1) || 0),
    tls: url.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}
