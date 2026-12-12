# Frontend F1 — Casca + temas

Primeira fatia da proposta de frontend no modelo de app de conversa
(simplicidade tipo WhatsApp, identidade CactivIA), aprovada por Marlon
em 2026-12-11. Só camada de apresentação: nenhum backend, contrato,
RLS ou regra muda.

## O que mudou

- **Tokens dos dois temas** (`apps/web/app/globals.css`): valores claros
  no `@theme`, escuros sobrescrevendo as mesmas variáveis sob
  `:root[data-theme='dark']`; variante `dark:` ligada ao atributo (o
  seletor do cliente manda, não o sistema). Destaque `--color-petroleo`:
  verde profundo `#0f7b5f` no claro, menta oficial `#3ecf9f` no escuro;
  `--color-sobre-acento` para texto legível sobre o destaque. Raios
  maiores: `--radius-campo` 12px, `--radius-painel` 16px.
- **Tema claro/escuro escolha do cliente** (`apps/web/lib/theme.ts`,
  `apps/web/components/app/theme-provider.tsx`,
  `apps/web/components/app/theme-selector.tsx`): script anti-flash no
  `<head>` do layout raiz marca `data-theme` antes da primeira pintura;
  preferência persistida em localStorage (`cactivia-tema`); primeira
  visita segue o sistema. Seletor segmentado Claro/Escuro: compacto no
  cabeçalho do celular (alvo de toque de 44px), completo na lateral do
  computador. O estado do seletor nasce determinístico (`light`, igual
  ao HTML do servidor) e reconcilia com o `data-theme` do script
  anti-flash logo após a hidratação — sem piscar o visual e sem o
  seletor ficar no tema errado quando o tema real é o escuro
  (regressão coberta em `apps/web/test/theme.test.ts`).
- **Casca** (`apps/web/components/app/app-shell.tsx`): celular com
  cabeçalho enxuto (marca + organização tocável com chevron, levando a
  `/organizacoes` para trocar de organização + seletor compacto) e navegação
  inferior fixa com ícones SVG + rótulo (Início, Importações, Contatos,
  Membros, Conta; sem organização: Organizações, Conta), alvos de toque
  ≥ 48px, `aria-current`, respiro inferior no conteúdo. Computador
  (`lg+`): navegação lateral com marca, organização, itens, seletor de
  tema e e-mail. API do `AppShell`/`PageTitle` inalterada — nenhuma
  página precisou mudar.
- **Marca oficial** (`apps/web/components/ui/brand.tsx`): símbolo de
  pontos/nós + wordmark Cactiv/IA, substituindo o arco com ponto âmbar.
  Usos ajustados à proporção larga (64x24): telas de autenticação,
  página não encontrada e carregamento inicial. Painel de autenticação
  usa `petroleo-escuro` (escuro nos dois temas) para manter contraste.
- **Contrastes do tema escuro** corrigidos onde o token novo quebraria:
  botão primário e aba de convite usam `text-sobre-acento`; alertas e
  selo de status usam `dark:text-petroleo` sobre `petroleo-claro`.
- **Teste de unidade** da lógica pura do tema:
  `apps/web/test/theme.test.ts`.

## Como testar

```bash
pnpm install
pnpm lint && pnpm format:check && pnpm typecheck && pnpm test
pnpm --filter @retorna/web build
pnpm web:dev   # abrir no celular e no computador
```

Manual: alternar Claro/Escuro no seletor (a escolha persiste ao
recarregar; primeira visita segue o sistema), navegar pela barra
inferior no celular e pela lateral no computador, conferir que o
conteúdo não fica atrás da barra inferior.

## Fora de escopo

Reestilizar listas/tabelas/wizard/diagnóstico (fatias F2/F3), renomear
Contatos, backend, contratos, RLS, regras de negócio e workflows de CI.
Nenhuma dependência nova.
