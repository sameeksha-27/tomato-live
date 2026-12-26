import { z } from 'zod';
import { badRequest } from './errors.js';

export const pointSchema = z.object({
  lat: z.number().min(-85).max(85), // Redis GEO supports latitude up to about 85
  lng: z.number().min(-180).max(180),
});

export function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  throw badRequest('Invalid request', result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
}
