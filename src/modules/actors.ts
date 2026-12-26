// Creates many test users at once. Used by the eval hook, the demo and the tests.
import { z } from 'zod';
import { tx, newId } from '../db.js';
import { signToken, type Role } from '../auth.js';
import { pointSchema } from '../validate.js';

export const actorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: pointSchema,
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export async function createActors(input: z.infer<typeof actorsSchema>, isDemo = false) {
  return tx(async (db) => {
    const make = async (role: Role, count: number) => {
      const made = [];
      for (let i = 0; i < count; i++) {
        const id = newId(role);
        const jitter = () => (isDemo ? (Math.random() - 0.5) * 0.03 : 0);
        await db.query('INSERT INTO users (id, role, name, lat, lng, is_demo) VALUES ($1,$2,$3,$4,$5,$6)',
          [id, role, `${role} ${i + 1}`, input.near.lat + jitter(), input.near.lng + jitter(), isDemo]);
        if (role === 'rider') await db.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [id, input.rider_capacity]);
        made.push({ id, token: signToken({ id, role }), ...(role === 'rider' && { capacity: input.rider_capacity }) });
      }
      return made;
    };
    return {
      riders: await make('rider', input.riders),
      restaurants: await make('restaurant', input.restaurants),
      customers: await make('customer', input.customers),
    };
  });
}
