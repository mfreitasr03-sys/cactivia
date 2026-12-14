# Frontend F4 — Playwright celular + computador, dois temas, fluxos

Fatia de testes de navegador: os fluxos do produto passam a rodar no
computador e no celular emulado, nos temas claro e escuro, além dos
cenários seriais que já existiam. Nenhuma tela, regra ou contrato muda —
só `apps/web/playwright.config.ts` e a nova spec
`apps/web/test/browser/fluxos.spec.ts`. Nenhum workflow muda: o job
"Supabase local" já instala o Chromium e roda `pnpm test:browser`.

## Projetos

- `desktop` (Desktop Chrome): `telas.spec.ts`, os 7 cenários seriais
  existentes (cadastro, convites, papéis, sair, reativação). Cria a conta
  sintética do dono, a organização e a lista "Leads parados (teste)".
- `desktop-fluxos` (Desktop Chrome) e `mobile` (descritor Pixel 7):
  `fluxos.spec.ts`, 8 testes em cada um, entrando com a mesma conta
  sintética. Dependem de `desktop` (`dependencies`), porque a criação de
  organização só é liberada para o e-mail do servidor de teste
  (`ORG_CREATION_ALLOWED_EMAILS`) — cada projeto não cria a própria.

## O que os fluxos cobrem

1. Entrar com senha, Início e navegação principal (no celular, Membros
   fora da barra inferior; no computador, na lateral), sem rolagem
   horizontal.
2. Temas: seletor Claro/Escuro marca `data-theme`, persiste em
   `localStorage` (`cactivia-tema`), sobrevive a recarregar com o seletor
   reconciliado e sem erro de hidratação no console.
3. Primeira visita segue o sistema: contexto novo com
   `prefers-color-scheme` escuro/claro nasce no tema certo, sem
   preferência salva (script anti-flash).
4. Contatos: lista, busca sem resultado, limpar busca e detalhe
   inexistente com volta à lista.
5. Reativação: lista priorizada em rascunho ("nada é enviado"), contagem
   e busca sem resultado.
6. Importação: wizard Arquivo → Colunas → Declaração com CSV sintético,
   mapeamento sugerido conferido, "Enviar e declarar" desabilitado sem
   confirmação e prova de que nenhuma requisição de importação saiu
   antes de cancelar. Nada é enviado.
7. Abordagem WhatsApp: candidato inexistente não abre conversa nem
   oferece envio (corte abaixo).
8. Conta/MFA: tela de verificação em duas etapas visível, sem ativar
   (ativar mudaria a conta sintética compartilhada dos projetos).

## Cortes e limites, declarados

- **Emulação não é aparelho.** `mobile` é o descritor Pixel 7 do
  Playwright: viewport, user-agent, toque e `isMobile` em Chromium. Não
  prova comportamento por modelo de celular, nem Safari/iOS. Um projeto
  iPhone usaria WebKit, que o workflow atual não instala (só Chromium);
  incluí-lo exige mudar `.github/workflows/`, fora desta fatia.
- **Sem contato importado neste cenário.** O job de browser não roda o
  worker de consolidação nem recebe o keyring de supressão, então não há
  contato real para abrir o detalhe nem candidato elegível para a tela de
  abordagem (conversa, cadência de 3, sinais de interesse, handoff). O
  detalhe e a abordagem são provados no estado inexistente, sem envio; a
  conversa em si é coberta pelos testes de integração existentes. Cobrir
  o caminho feliz no navegador exige worker + keyring no job — mudança de
  workflow, decisão separada.
- **MFA não é ativado** no teste de Conta, pelo motivo acima; enrollment
  e guard são cobertos pelos testes existentes de MFA.

## Como rodar

Mesmos requisitos de `pnpm test:browser` (Supabase local + web no ar +
`playwright install chromium`), ver README. Para um projeto só:
`pnpm --filter @retorna/web exec playwright test --project=mobile`
(a dependência `desktop` roda antes, por desenho).

Os projetos de fluxos compartilham uma sessão por projeto (login único no
`beforeAll`, mais o login pela interface do primeiro teste): o rate limit
real de login é 10 por e-mail em 15 minutos, e um login por teste
estouraria o limite no segundo projeto.
