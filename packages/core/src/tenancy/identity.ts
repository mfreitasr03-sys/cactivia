import { z } from 'zod';
import { TenancyError } from './errors';

/**
 * Usuário autenticado. DEVE vir de uma sessão verificada no servidor (Etapa 1,
 * PR 3); nunca de dados enviados pelo cliente. Os serviços confiam neste valor.
 */
export interface AuthenticatedUser {
  id: string;
  email: string;
}

const identity = z.object({ id: z.uuid(), email: z.email() });

export function normalizeUser(u: AuthenticatedUser): AuthenticatedUser {
  const parsed = identity.safeParse({ id: u?.id, email: u?.email?.trim().toLowerCase() });
  if (!parsed.success) throw new TenancyError('invalid_input');
  return parsed.data;
}

export function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw new TenancyError('invalid_input');
  return r.data;
}
