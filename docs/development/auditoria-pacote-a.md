# Auditoria completa — Pacote A (segurança barata, código pequeno, dispositivos, governança)

Correções da Etapa 1 da auditoria completa (2026-12-13), sem fechar gate.

## Área 1 — segurança

- **Open redirect (M1):** `safeNextPath` rejeita espaço e controles
  (tab/newline/CR) em qualquer posição — o parser de URL do navegador os
  removeria e transformaria `/%09/evil.com` em `//evil.com`.
- **JSON com teto (M5):** `readJson` exige `Content-Type: application/json`
  (415 fora disso) e teto no stream — 64 KiB padrão, 512 KiB na declaração
  de importação (columnMap) — com 413 no estouro, mesmo com
  Content-Length mentiroso. `columnMapSchema` limita registros a 200
  chaves e chaves/valores a 200 caracteres.
- **Cabeçalhos (M4):** CSP completa com nonce por requisição no `proxy.ts`
  (script do tema e scripts do Next com nonce; `unsafe-eval` só em dev),
  HSTS sob https e Permissions-Policy fechada. Piso estático
  `frame-ancestors 'none'` permanece no `next.config.ts`.
- **Env TLS/https/chave (M6):** staging/produção exigem https em
  `APP_BASE_URL`/`SUPABASE_URL`; produção exige `sslmode=verify-full` em
  todas as URLs de banco; staging aceita `no-verify` como exceção
  documentada da demo (criptografa sem verificar identidade) e rejeita
  ausência/`disable`/`prefer`/`allow`. `sslmode` repetido na URL é sempre
  recusado (o pg usa a última ocorrência — `verify-full` seguido de
  `disable` contornaria o gate), em qualquer ambiente e nos quatro
  schemas de banco (app/worker/migrator/monitor). Chave publicável por allowlist:
  `sb_publishable_` ou JWT legado com claim `role=anon` — `service_role`
  legado não passa mais.
- **Elegibilidade (M13):** canal `is_valid=false` →
  `ineligible/channel_invalid`; `captured_at` futuro →
  `ineligible/permission_not_yet_valid`. Vale no motor individual e no
  lote (mesma função pura); regras sobem para `eligibility-v2`.

## Área 2 — worker e testes

- Dependências do bundle do worker declaradas (`csv-parse`,
  `libphonenumber-js`) com smoke test de imports externos sem hoist.
- Singleton pg-boss da web limpa o cache na rejeição (retry possível).
- Flake do watchdog de erasure: medição antes da limpeza, tetos derivados.
- Teste vazio virou `it.todo` honesto.

## Área 3 — interface e governança

- Alvos de toque ≥44px e inputs a 16px (sem zoom automático no iOS);
  navegação inferior legível em 320px.
- README/roadmap/environments/índice/open-decisions alinhados ao estado
  real da main, sem fechar gate nem issue.

## Evidência

Unidade completa local: 498/498, incluindo as regressões de
`sslmode` duplicado nos quatro schemas de banco.

## Fora deste pacote

MFA completo, rate limit de auth, batching de importação/recovery,
grants pg-boss e segunda barreira do banco, F4 Playwright mobile —
Pacotes B/C, com decisões próprias. Latência estrutural da demo
inalterada.
