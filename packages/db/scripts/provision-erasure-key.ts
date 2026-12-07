/**
 * Registra (ou rotaciona) a chave PÚBLICA de assinatura D12 no banco.
 *
 * Uso (após as migrations):
 *   ERASURE_SIGNING_KEY_ID=k2 ERASURE_SIGNING_PUBLIC_KEY=<base64 32 bytes> \
 *     pnpm --filter @retorna/db exec tsx scripts/provision-erasure-key.ts
 *
 * Executado por um administrador com a credencial do migrador (dono da
 * tabela). Rotação: a chave 'current' anterior é rebaixada para
 * 'previous' (continua verificando durante a janela) e a nova entra como
 * 'current'. Para aposentar uma 'previous', atualize o status dela para
 * 'retired' por SQL administrativo. Os papéis da aplicação não têm
 * NENHUM grant sobre a tabela.
 */
import pg from 'pg';
import { z } from 'zod';
import { loadEnv } from '@retorna/config';

const env = loadEnv(
  z.object({
    DATABASE_URL_MIGRATOR: z.url(),
    ERASURE_SIGNING_KEY_ID: z.string().regex(/^[A-Za-z0-9._-]{1,32}$/),
    ERASURE_SIGNING_PUBLIC_KEY: z.string().min(1),
  }),
);

const pub = Buffer.from(env.ERASURE_SIGNING_PUBLIC_KEY, 'base64');
if (pub.length !== 32 || pub.toString('base64') !== env.ERASURE_SIGNING_PUBLIC_KEY) {
  throw new Error('ERASURE_SIGNING_PUBLIC_KEY deve ser base64 de exatamente 32 bytes');
}

const client = new pg.Client({ connectionString: env.DATABASE_URL_MIGRATOR });
await client.connect();
try {
  await client.query('begin');
  await client.query(
    `update ops.erasure_signing_keys set status = 'previous'
      where status = 'current' and key_id <> $1`,
    [env.ERASURE_SIGNING_KEY_ID],
  );
  await client.query(
    `insert into ops.erasure_signing_keys (key_id, public_key, status)
     values ($1, $2, 'current')
     on conflict (key_id) do update
       set public_key = excluded.public_key, status = 'current', retired_at = null`,
    [env.ERASURE_SIGNING_KEY_ID, pub],
  );
  await client.query('commit');
  console.info(`Chave pública '${env.ERASURE_SIGNING_KEY_ID}' registrada como current.`);
} catch (e) {
  await client.query('rollback');
  throw e;
} finally {
  await client.end();
}
