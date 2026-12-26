// One error class so every API error has the same shape.
export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}
export const badRequest = (m: string, d?: unknown) => new AppError(400, 'VALIDATION_ERROR', m, d);
export const unauthorized = (m = 'Missing or invalid token') => new AppError(401, 'UNAUTHORIZED', m);
export const forbidden = (m = 'You are not allowed to do this') => new AppError(403, 'FORBIDDEN', m);
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, m: string) => new AppError(409, code, m);
