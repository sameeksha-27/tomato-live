import { Router, type Request, type RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { config } from './config.js';
import { pool, tx, newId } from './db.js';
import { AppError, conflict, forbidden, unauthorized } from './errors.js';
import { limit } from './rateLimit.js';
import { pointSchema, parse } from './validate.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type User = { id: string; role: Role };
declare global {
  namespace Express { interface Request { user?: User } }
}

export const signToken = (user: User) =>
  jwt.sign({ role: user.role }, config.jwtSecret, { subject: user.id, expiresIn: '7d' });

/** Checks the JWT and, if roles are given, that the user has one of them. */
export function auth(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    const header = req.headers.authorization;
    // Browsers cannot set headers on EventSource, so tracking also accepts ?token=
    const token = header?.startsWith('Bearer ') ? header.slice(7)
      : req.path.endsWith('/track') ? String(req.query.token ?? '') : '';
    try {
      const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
      req.user = { id: String(payload.sub), role: payload.role };
    } catch {
      throw unauthorized();
    }
    if (roles.length && !roles.includes(req.user.role)) throw forbidden();
    next();
  };
}

/** A rider may only act as themself. Admin may act for anyone. */
export function assertSelf(req: Request, id: string) {
  if (req.user!.role !== 'admin' && req.user!.id !== id) throw forbidden();
}

const registerSchema = z.object({
  name: z.string().trim().min(1).max(80),
  email: z.email().max(120),
  password: z.string().min(8).max(72),
  role: z.enum(['customer', 'restaurant', 'rider']), // admin cannot self-register
  location: pointSchema.optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});
const loginSchema = z.object({ email: z.email(), password: z.string() });

export const authRouter = Router();
const perIp = limit('auth', 30, (req) => req.ip ?? 'unknown');

authRouter.post('/register', perIp, async (req, res) => {
  const body = parse(registerSchema, req.body);
  const hash = await bcrypt.hash(body.password, 10);
  const id = newId(body.role);
  await tx(async (db) => {
    const inserted = await db.query(
      `INSERT INTO users (id, role, name, email, password_hash, lat, lng)
       VALUES ($1,$2,$3,lower($4),$5,$6,$7) ON CONFLICT (email) DO NOTHING`,
      [id, body.role, body.name, body.email, hash, body.location?.lat, body.location?.lng]);
    if (!inserted.rowCount) throw conflict('EMAIL_TAKEN', 'This email is already registered');
    if (body.role === 'rider') await db.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [id, body.capacity ?? 2]);
  });
  res.status(201).json({ id, role: body.role, token: signToken({ id, role: body.role }) });
});

authRouter.post('/login', perIp, async (req, res) => {
  const body = parse(loginSchema, req.body);
  const { rows } = await pool.query('SELECT id, role, password_hash FROM users WHERE email = lower($1)', [body.email]);
  const user = rows[0];
  if (!user?.password_hash || !(await bcrypt.compare(body.password, user.password_hash))) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
  }
  res.json({ id: user.id, role: user.role, token: signToken(user) });
});

export async function seedAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  await pool.query(
    `INSERT INTO users (id, role, name, email, password_hash) VALUES ($1,'admin','Admin',lower($2),$3)
     ON CONFLICT (email) DO NOTHING`,
    [newId('admin'), config.adminEmail, await bcrypt.hash(config.adminPassword, 10)]);
}
