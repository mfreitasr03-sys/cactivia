import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Guardas dos urgentes da auditoria minuciosa (2026-12-13):
 * 1. leitura da mensagem da fila dentro da transação reusa a conexão (tx),
 *    nunca o pool — senão o pool deadlocka com todas as conexões ocupadas;
 * 3. rotas de supressão leem o corpo com readJson (teto + Content-Type);
 *    a proibição de request.json()/req.json() nas rotas é regra ESLint
 *    (SLOP-06a, tools/eslint/web-auth-rules.test.ts).
 * O item 2 (release de erasure proibido) é comportamental e vive nos
 * testes de integração de supressão/exclusão/consolidação.
 */
const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (p: string) => readFileSync(join(root, p), 'utf8');

describe('urgentes da auditoria minuciosa', () => {
  it('ensureImportEnqueued passa a transação ao getJobById', () => {
    const service = read('packages/core/src/imports/service.ts');
    const calls = service.match(/publisher\.getJobById\([^)]*\)/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toContain(', tx)');
  });

  it('getJobById da web executa no tx quando presente', () => {
    const queue = read('apps/web/lib/queue.ts');
    expect(queue).toContain('async getJobById(id, tx)');
    expect(queue).toContain('const executor = tx ?? getDb();');
  });

  it('rotas de supressão usam readJson', () => {
    for (const route of [
      'apps/web/app/api/organizations/[orgId]/suppressions/route.ts',
      'apps/web/app/api/organizations/[orgId]/suppressions/[entryId]/route.ts',
    ]) {
      const src = read(route);
      expect(src).toContain('readJson(request)');
    }
  });

  it('criação manual de supressão não aceita reason erasure', () => {
    const route = read('apps/web/app/api/organizations/[orgId]/suppressions/route.ts');
    expect(route).not.toMatch(/z\.enum\(\[[^\]]*'erasure'/);
  });
});
