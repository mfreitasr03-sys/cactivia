import { z } from 'zod';
import { HttpError } from '../http';

export const credentials = z.object({
  email: z.email().transform((e) => e.trim().toLowerCase()),
  password: z.string().min(12).max(200),
});
export const emailOnly = z.object({ email: z.email().transform((e) => e.trim().toLowerCase()) });

export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body);
  if (!r.success) throw new HttpError(400, 'invalid_input');
  return r.data;
}
