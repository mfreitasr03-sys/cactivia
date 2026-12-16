import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Guardas dos urgentes da auditoria minuciosa (2026-12-13):
 * 3. rotas de supressão leem o corpo com readJson (teto + Content-Type);
 *    a proibição de request.json()/req.json() nas rotas é regra ESLint
 *    (SLOP-06a, tools/eslint/web-auth-rules.test.ts).
 * O item 1 (leitura da mensagem da fila dentro da transação reusando a
 * conexão tx, nunca o pool) é comportamental desde o SLOP-06b-2: caminhos
 * A/B/C de ensureImportEnqueued em packages/core/test/imports.int.test.ts e
 * visibilidade transacional de getJobById em apps/web/test/imports.int.test.ts.
 * O item 2 (release de erasure proibido) é comportamental e vive nos
 * testes de integração de supressão/exclusão/consolidação.
 */
const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (p: string) => readFileSync(join(root, p), 'utf8');

describe('urgentes da auditoria minuciosa', () => {
  it('rotas de supressão usam readJson', () => {
    for (const route of [
      'apps/web/app/api/organizations/[orgId]/suppressions/route.ts',
      'apps/web/app/api/organizations/[orgId]/suppressions/[entryId]/route.ts',
    ]) {
      const src = read(route);
      expect(src).toContain('readJson(request)');
    }
  });
});
