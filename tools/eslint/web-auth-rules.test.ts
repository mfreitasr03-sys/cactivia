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

  it('proíbe request.json()/req.json() nas rotas da API, aceita readJson', async () => {
    const route = 'apps/web/app/api/organizations/route.ts';
    expect(
      await rules(route, 'export const f = async (request: any) => request.json();\n'),
    ).toContain('no-restricted-syntax');
    expect(await rules(route, 'export const f = async (req: any) => req.json();\n')).toContain(
      'no-restricted-syntax',
    );
    expect(
      await rules(
        route,
        'declare const readJson: any;\nexport const f = async (request: any) => readJson(request);\n',
      ),
    ).not.toContain('no-restricted-syntax');
    // Fora das rotas, .json() de resposta continua permitido.
    expect(
      await rules('apps/web/lib/x.ts', 'export const f = async (res: any) => res.json();\n'),
    ).not.toContain('no-restricted-syntax');
  });

  it('proíbe next/link fora das exceções e aceita nelas', async () => {
    const code = "import Link from 'next/link';\nexport const L = Link;\n";
    expect(await rules('apps/web/components/app/x.tsx', code)).toContain('no-restricted-imports');
    for (const file of [
      'apps/web/components/app/pending-link.tsx',
      'apps/web/components/app/page-error.tsx',
      'apps/web/components/auth/invite-flow.tsx',
      'apps/web/app/not-found.tsx',
    ]) {
      expect(await rules(file, code), file).not.toContain('no-restricted-imports');
    }
    // A exceção libera só o next/link: withTenant segue proibido nela.
    expect(
      await rules(
        'apps/web/components/app/pending-link.tsx',
        "import { withTenant } from '@retorna/db';\nexport const w = withTenant;\n",
      ),
    ).toContain('no-restricted-imports');
  });

  it('proíbe prefetch={true} e aceita o padrão automático', async () => {
    const file = 'apps/web/components/app/x.tsx';
    expect(
      await rules(file, 'declare const Link: any;\nexport const L = <Link prefetch={true} />;\n'),
    ).toContain('no-restricted-syntax');
    // Forma abreviada sem valor equivale a prefetch={true} em JSX.
    expect(
      await rules(
        file,
        'declare const PendingLink: any;\nexport const L = <PendingLink prefetch />;\n',
      ),
    ).toContain('no-restricted-syntax');
    expect(
      await rules(file, 'declare const Link: any;\nexport const L = <Link prefetch={false} />;\n'),
    ).not.toContain('no-restricted-syntax');
    expect(
      await rules(file, 'declare const Link: any;\nexport const L = <Link href="/" />;\n'),
    ).not.toContain('no-restricted-syntax');
    expect(
      await rules(
        file,
        'declare const Link: any;\ndeclare const prefetch: any;\nexport const L = <Link prefetch={prefetch} />;\n',
      ),
    ).not.toContain('no-restricted-syntax');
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
