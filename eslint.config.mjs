import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import retorna from './tools/eslint/module-boundaries.js';

/** Arquivos autorizados a importar withTenant. */
export const WITH_TENANT_ALLOWED = [
  'packages/db/src/**', // definição de withTenant e base de withMember/withUser
  'packages/db/test/**', // testes de isolamento e RLS
  'apps/worker/src/**', // worker: processos de sistema, sem usuário
  'apps/worker/test/**', // testes do worker
  'packages/core/src/tenancy/organizations.ts', // criação: ainda não existe membership
  'packages/core/src/tenancy/invitations.ts', // aceite: o usuário ainda não é membro
  'packages/core/src/imports/service.ts', // PR 2.5b: ensureImportEnqueued e o backfill de auditoria também rodam em contexto de sistema (ator system), sem usuário — desenho aprovado no §12.10
  'packages/core/src/imports/consolidate.ts', // PR 2.5c: consolidação roda no worker, em contexto de sistema (ator system); a organização do payload é só localizador e o job é recarregado sob RLS — desenho do §12.10
  'packages/core/src/imports/purge.ts', // PR 2.5d: expurgo administrativo (§12.13) roda com o papel de migração, em contexto de sistema por organização (ator system), nunca a partir de requisição de usuário
  'packages/core/src/imports/file-purge-sweep.ts', // PR B1/X1: varredor (worker) e manual (CLI) rodam em contexto de sistema por organização (ator system), sem usuário — a organização vem da descoberta (registro) ou de --org explícito, e F1 revalida sob RLS forçada
  'packages/core/test/file-purge-sweep.int.test.ts', // PR B1/X1: testes do varredor — semeadura de sistema (sem requisição de usuário); a org vem do contexto de teste e F1 revalida sob RLS forçada
  'packages/core/test/purge-imports-cli.int.test.ts', // PR B1/X1: testes do CLI manual — semeadura de sistema (sem requisição de usuário); a org vem do contexto de teste
  'packages/core/test/monitor-check.int.test.ts', // G-21/G-22: testes do executor de monitoramento — semeadura de sistema (sem requisição de usuário); a org vem do contexto de teste e o executor roda como o papel de sistema retorna_monitor
  'packages/core/scripts/bench-file-purge-sweep.ts', // PR B1/X1: benchmark BM-1 — semeadura de sistema por org com GUC explícito (sem requisição de usuário), como bench-erasure.ts
  'packages/core/src/policy/suppression.ts', // PR 2.7a: fluxos de sistema de supressão/revogação (ator system, papel worker) operam por organização sem usuário; os fluxos de usuário do mesmo arquivo usam withMember
  'packages/core/src/messaging/service.ts', // fase WhatsApp: webhook do provedor grava a resposta do lead em contexto de sistema (ator system, organização da instância configurada no ambiente e segredo do webhook); os fluxos de usuário do mesmo arquivo usam withMember
  'packages/core/src/policy/eligibility.ts', // PR 2.7b: a variante de sistema do motor de elegibilidade avalia por organização sem usuário (worker/send gate futuro); a variante de usuário usa withMember
  'packages/core/src/policy/erasure-async.ts', // Etapa 2.7c-5: executor de exclusão assíncrona (worker/CLI) roda em contexto de sistema por organização (ator system), sem usuário — a organização vem da descoberta (registro) ou de --org explícito, e as funções controladas revalidam sob RLS forçada
  'packages/core/test/erasure-async.int.test.ts', // Etapa 2.7c-5: testes do executor — semeadura de sistema (sem requisição de usuário); a org vem do contexto de teste
  'packages/core/scripts/bench-erasure-async.ts', // Etapa 2.7c-5: benchmark T12 — semeadura de sistema por org com GUC explícito (sem requisição de usuário), como bench-erasure.ts
  'packages/core/src/context/service.ts', // Etapa 2.8: variante de sistema do Context Engine constrói snapshot por organização sem usuário (lote da demo/2.9 no worker); a variante de usuário usa withMember
];

export default tseslint.config(
  {
    ignores: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/next-env.d.ts', 'supabase/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    plugins: { retorna },
    rules: {
      'retorna/module-boundaries': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['error', { allow: ['warn', 'error', 'info'] }],
      // Fronteira de contexto (docs/architecture/security.md §1.1): withTenant não
      // verifica membership. Requisições de usuário usam withMember/withUser.
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@retorna/db',
              importNames: ['withTenant'],
              message:
                'withTenant é restrito ao worker e a fluxos de sistema aprovados. Em requisições de usuário use withMember (ou withUser). Novo uso de sistema: adicione o arquivo a WITH_TENANT_ALLOWED com justificativa.',
            },
          ],
        },
      ],
    },
  },
  {
    // Web: autenticação só no servidor. Proíbe getSession() (lê o cookie sem
    // revalidar), cliente Supabase de navegador e cliente genérico (que poderia
    // receber a chave de serviço). Mantém a restrição de withTenant.
    files: ['apps/web/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[property.name='getSession']",
          message:
            'getSession() não verifica o token. No servidor use requireUser() (getClaims/getUser).',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@retorna/db',
              importNames: ['withTenant'],
              message:
                'withTenant é restrito ao worker e a fluxos de sistema aprovados. Em requisições de usuário use withMember (ou withUser).',
            },
            {
              name: '@supabase/ssr',
              importNames: ['createBrowserClient'],
              message: 'Autenticação só no servidor: não há cliente Supabase no navegador.',
            },
            {
              name: '@supabase/supabase-js',
              importNames: ['createClient'],
              message: 'Use createAuthClient (lib/supabase/server.ts) com a chave publicável.',
            },
          ],
        },
      ],
    },
  },
  {
    // Usos aprovados de withTenant. Cada entrada precisa de justificativa; não use
    // padrões amplos (ex.: packages/**). Esta regra organiza o código, mas não
    // substitui autenticação nem a verificação de membership.
    files: WITH_TENANT_ALLOWED,
    rules: { 'no-restricted-imports': 'off' },
  },
);
