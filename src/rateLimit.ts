// Bonus: fixed-window rate limiting in Redis, so it works across many instances.
import type { Request, RequestHandler } from 'express';
import { redis } from './redis.js';
import { AppError } from './errors.js';

export function limit(name: string, perMinute: number, key: (req: Request) => string): RequestHandler {
  return async (req, res, next) => {
    const window = Math.floor(Date.now() / 60_000);
    const redisKey = `rl:${name}:${key(req)}:${window}`;
    const [[, count]] = (await redis.multi().incr(redisKey).expire(redisKey, 60).exec()) as [[null, number]];
    res.setHeader('X-RateLimit-Limit', perMinute);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, perMinute - count));
    if (count > perMinute) {
      res.setHeader('Retry-After', 60 - (Math.floor(Date.now() / 1000) % 60));
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests, please slow down');
    }
    next();
  };
}
