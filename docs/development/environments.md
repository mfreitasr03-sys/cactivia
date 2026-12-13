# Ambientes

> Valores de credenciais nunca vão para o repositório; só os nomes das variáveis (`.env.example`).

## Versões fixadas

| Item | Versão | Onde |
|---|---|---|
| Node.js | **24.23.0** (LTS) | `.nvmrc`, `engines` |
| pnpm | 10.28.0 | `packageManager` |
| PostgreSQL | 17 | `supabase/config.jsonc`, serviço do CI |
| Supabase CLI | 3.5.0 (mínimo **3.1.0**) | `devDependencies`; versões anteriores ignoram `config.jsonc` e sobem com configuração padrão |
| TypeScript | 6.0.x | Limitado pelo typescript-eslint (`<6.1`); TS 7 fica para quando houver suporte |

## Papéis de banco

| Papel | Usado por | Pode | Não pode |
|---|---|---|---|
| `postgres` (admin) | `pnpm db:bootstrap`, uma vez por ambiente | Criar papéis | Ser usado por aplicação, worker ou testes |
| `retorna_migrator` | `pnpm db:migrate` / `db:reset` | Criar schemas e tabelas (é o dono) | Superusuário, `BYPASSRLS`, criar papéis ou bancos |
| `retorna_app` | Web (Next.js) | DML em `app` (sob RLS), enfileirar jobs | DDL, `BYPASSRLS`, acessar `ops`, assumir outro papel |
| `retorna_worker` | Worker | DML em `app` (sob RLS), `ops`, fila | DDL, `BYPASSRLS`, criar filas, assumir outro papel |
| `retorna_monitor` | Executor de monitoramento (G-21/G-22) | Leitura de estado operacional e registro dos checks (`ops.monitor_check_runs`) | DML de produto, DDL, `BYPASSRLS` |

Regras invariáveis, cobertas por testes de integração:
- Toda tabela do schema `app` tem RLS **habilitado e forçado** (teste-guarda).
- Sem `withTenant()`, `app.current_organization_id()` lança `RETORNA_TENANT_CONTEXT_MISSING`. Não existe organização padrão.
- O contexto de organização vale só para a transação (`set_config(..., true)`).

## Local

Pré-requisitos: Node 24.23.0, pnpm 10, Docker (para o Supabase local). Use a CLI do projeto (`pnpm db:start`), não uma instalação global antiga.

```bash
pnpm install
pnpm db:start                 # Supabase local (Postgres 17 na porta 54322)
cp .env.example .env          # preencha as senhas dos papéis
set -a; . ./.env; set +a
pnpm db:bootstrap             # cria os papéis (admin, uma vez)
pnpm db:migrate               # aplica migrações com retorna_migrator
pnpm worker:dev               # worker
pnpm web:dev                  # web: http://localhost:3000/api/health
pnpm test && pnpm test:integration
```

- `pnpm db:reset` recria o banco do zero; recusa rodar fora de `APP_ENV=local|test`.
- As migrações do Supabase CLI ficam desabilitadas: a única fonte é `packages/db/migrations` (Drizzle).

### Variáveis da web (autenticação)

| Variável | Observação |
|---|---|
| `APP_BASE_URL` | Base pública (Origin e redirecionamentos). Produção: https obrigatório |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | Do `pnpm exec supabase status`. Só no servidor; nunca a chave de serviço |
| `ORG_CREATION_ALLOWED_EMAILS` | E-mails separados por vírgula; vazio = ninguém cria organização |
| `AUTH_REQUIRE_MFA_FOR_ADMINS` | `true`/`false`, sem padrão. `false` até existir fluxo de MFA |
| `AUTH_EMAIL_CONFIRMATION_REQUIRED` | Declaração de que o provedor exige confirmação de e-mail (autoconfirm desligado). Produção recusa o boot sem `true` explícito; staging de demo pode declarar `false` (2.7c-4) |

E-mails do Supabase local (confirmação e magic link) aparecem em http://127.0.0.1:54324.

## Teste (CI)

GitHub Actions (`.github/workflows/ci.yml`), em todo PR e push na `main`:

| Job | O que faz |
|---|---|
| Lint, formato, tipos e testes de unidade | ESLint (inclui regra de fronteiras), Prettier, `tsc`, Vitest |
| Testes de integração (Postgres 17) | Serviço `postgres:17` efêmero → bootstrap → migração (duas vezes) → reset → testes **sem** a credencial administrativa |
| Build web e worker | `next build` e bundle do worker |
| Supabase local (Docker) | Supabase real: bootstrap, migração, reset, toda a integração e autenticação de ponta a ponta contra `next start` (cadastro, e-mail, login, renovação, logout, magic link) e as telas no Chromium com Playwright (seis cenários: cadastro e organização, convites em outra aba e na mesma aba, papéis, troca de conta, logout). Roda em todo PR |

As senhas no workflow são de um banco descartável do CI, não segredos.

Variáveis dos testes de ponta a ponta (definidas no workflow): `E2E_BASE_URL` (web em `next start`), `E2E_MAIL_URL` (Mailpit do Supabase local, exportado por `tools/supabase-status-env.mjs`), `E2E_OWNER_EMAIL` (testes HTTP) e `E2E_UI_OWNER_EMAIL` (telas); os dois e-mails de dono entram em `ORG_CREATION_ALLOWED_EMAILS`. Nenhum teste usa chave de serviço.

## Staging de demonstração (no ar)

Ambiente de demonstração da Etapa 2, custo **US$ 0** (planos gratuitos), com dados sintéticos. Não é produção e não deve receber dados reais de clientes.

| Item | Como está |
|---|---|
| Web | Vercel (plano gratuito) em [cactivia-demo.vercel.app](https://cactivia-demo.vercel.app), `APP_ENV=staging` |
| Worker | Render (plano gratuito), com health HTTP mínimo atrás de `PORT` (`apps/worker/src/health.ts`) |
| Banco | Supabase, região `sa-east-1` (São Paulo), migrações de `packages/db/migrations` aplicadas |
| Declaração de importação | `demo-v1`, válida **só** em staging (`packages/config/src/declarations.ts`); em produção nenhuma versão está aprovada e a importação fica bloqueada (fail-closed) |
| Segredos | Somente nos gerenciadores de cada plataforma; nunca em `.env` versionado |

Limites conhecidos dos planos gratuitos (aceitos para demonstração, não para operação):

- O worker gratuito **dorme após ~15 min sem uso**; a primeira importação depois disso espera ele acordar.
- O worker roda longe do banco (outra região), então importações são lentas (minutos mesmo em bases pequenas de demonstração).
- Sem garantia de disponibilidade, backup ou suporte dos planos gratuitos; limites de uso das plataformas podem pausar o ambiente.
- **Exceção de TLS só neste staging:** as conexões com o banco usam `sslmode=no-verify` (criptografa sem verificar o certificado). É exceção do ambiente de demonstração e **não** pode ser copiada para produção, onde a verificação de certificado é obrigatória.

## Produção

Ainda não provisionada (depende de PD-07 e PD-09; o staging de demonstração não decide essas pendências). Quando for:

| Item | Decisão |
|---|---|
| Banco | Projeto Supabase próprio, região proposta `sa-east-1` (PD-09) |
| Papéis | `pnpm db:bootstrap` executado uma vez pelo admin do projeto; senhas geradas e guardadas no gerenciador de segredos |
| Migrações | Etapa do pipeline de deploy com `DATABASE_URL_MIGRATOR`, antes do código novo (*expand/contract*) |
| Web | Vercel, com `APP_ENV=production` e `DATABASE_URL_APP` como variáveis do projeto |
| Worker | Container (PD-07) com `APP_ENV=production` e `DATABASE_URL_WORKER` |
| Monitor | Cron a cada 5 min (G-21/G-22) com `APP_ENV` e `DATABASE_URL_MONITOR`; canal de alerta ainda aberto (G-22) |
| Conexão do worker | Conexão direta ou *session pooler* (pg-boss mantém sessões longas); não usar *transaction pooler* |
| TLS do banco | Verificação de certificado obrigatória; `sslmode=no-verify` é exceção exclusiva do staging de demonstração |
| API de dados do Supabase | Não expor os schemas `app`, `ops` e `pgboss` (manter só os padrões) |
| Segredos | Somente nos gerenciadores de cada plataforma; nunca em `.env` versionado |
| `db:reset` | Bloqueado por código fora de `local`/`test` |
| Declaração de importação | Nenhuma versão aprovada para produção até decisão de produto/jurídico; sem ela, importação bloqueada (fail-closed) |
