import type { NextRequest } from 'next/server';
import { createOrganization } from '@retorna/core/tenancy';
import { requireUser } from '../../../lib/auth/session';
import { handle, json, readJson } from '../../../lib/http';

/** Cria organização. Lista permitida só da configuração do servidor. */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase, db, env }) => {
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const body = await readJson(request);
    const result = await createOrganization(
      db,
      user,
      { name: body.name as string, timezone: body.timezone as string },
      { allowedEmails: env.ORG_CREATION_ALLOWED_EMAILS },
    );
    return json(result, 201);
  });
}
