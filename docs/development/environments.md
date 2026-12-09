# Ambientes

> Etapa 0. Valores de credenciais nunca vão para o repositório; só os nomes das variáveis (`.env.example`).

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

## Staging e produção

Ainda não provisionados (dependem de PD-07 e PD-09). Quando forem:

| Item | Decisão |
|---|---|
| Banco | Projeto Supabase por ambiente, região proposta `sa-east-1` (PD-09) |
| Papéis | `pnpm db:bootstrap` executado uma vez pelo admin do projeto; senhas geradas e guardadas no gerenciador de segredos |
| Migrações | Etapa do pipeline de deploy com `DATABASE_URL_MIGRATOR`, antes do código novo (*expand/contract*) |
| Web | Vercel, com `APP_ENV` e `DATABASE_URL_APP` como variáveis do projeto |
| Worker | Container (PD-07) com `APP_ENV` e `DATABASE_URL_WORKER` |
| Monitor | Render Cron (G-21/G-22, a cada 5 min) com `APP_ENV` e `DATABASE_URL_MONITOR` |
| Conexão do worker | Conexão direta ou *session pooler* (pg-boss mantém sessões longas); não usar *transaction pooler* |
| API de dados do Supabase | Não expor os schemas `app`, `ops` e `pgboss` (manter só os padrões) |
| Segredos | Somente nos gerenciadores de cada plataforma; nunca em `.env` versionado |
| `db:reset` | Bloqueado por código fora de `local`/`test` |
