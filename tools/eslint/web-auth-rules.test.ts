import { execSync } from 'node:child_process';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const eslint = new ESLint({ cwd: process.cwd() });
async function rules(filePath: string, code: string) {
  const [res] = await eslint.lintText(code, { filePath });
  return res!.messages.map((m) => m.ruleId);
}

describe('regras de autenticação na web', () => {
  it('proíbe getSession()', async () => {
    expect(
      await rules('apps/web/lib/x.ts', 'export const f = (s: any) => s.auth.getSession();\n'),
    ).toContain('no-restricted-syntax');
  });

  it('proíbe cliente Supabase de navegador e cliente genérico', async () => {
    expect(
      await rules(
        'apps/web/lib/x.ts',
        "import { createBrowserClient } from '@supabase/ssr';\nexport const c = createBrowserClient;\n",
      ),
    ).toContain('no-restricted-imports');
    expect(
      await rules(
        'apps/web/lib/x.ts',
        "import { createClient } from '@supabase/supabase-js';\nexport const c = createClient;\n",
      ),
    ).toContain('no-restricted-imports');
  });

  it('mantém withTenant proibido na web', async () => {
    expect(
      await rules(
        'apps/web/lib/x.ts',
        "import { withTenant } from '@retorna/db';\nexport const w = withTenant;\n",
      ),
    ).toContain('no-restricted-imports');
  });

  it('nenhuma chave de serviço no código versionado', () => {
    const hits = execSync(
      // Código da aplicação, testes e CI. Exceções: a própria validação que recusa a chave.
      "git grep -nIiE 'service_role|sb_secret_|SUPABASE_SERVICE' -- apps packages .github ':!packages/config/src/env.ts' ':!packages/config/test/*' || true",
      { encoding: 'utf8' },
    );
    expect(hits.trim()).toBe('');
  });
});
