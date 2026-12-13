# Design mistura v2 — Fatia 1: tokens, componentes base e Início

Implementação da especificação visual v2 aprovada por Marlon em
2026-12-13 ("Excelente" para a mistura; "Pode iniciar" para começar a
implementação — merge continua exigindo autorização expressa separada).

A mistura: base Essencial (fonte grande, número-herói, botões em
pílula, cantos bem arredondados), cores de categoria Vibrante (cada
status e ação com cor + ícone + texto, nunca só cor) e tema escuro
Central (mesmo layout e componentes do claro; só os tokens mudam).
Identidade preservada: logo de pontos/nós em verde menta `#3ecf9f`,
wordmark "Cactiv" + "IA" em destaque, eyebrow "REVENUE RECOVERY INTELLIGENCE",
headline "Sua próxima venda pode estar parada no seu CRM."

## Escopo desta fatia

- **Tokens v2 nos dois temas** (`apps/web/app/globals.css`), nos nomes
  já usados pelo app para nenhuma tela precisar mudar de nome:
  `--color-petroleo` é a marca (`#0f7b5f` no claro, menta no escuro),
  `--color-petroleo-escuro` é o fundo de marca do hero (`#0b543f` /
  `#12302a`), `--color-acao` é o botão principal (menta nos dois
  temas, texto verde bem escuro), e as cinco categorias ganham
  superfície + texto próprios (`--color-cat-*`). Escala tipográfica
  v2 na mesma família Schibsted Grotesk (herói, título, cartão,
  rótulo, eyebrow), raios grandes (card 26px, tile 22px, campo 20px,
  pílula 999px) e sombra suave esverdeada no claro / borda no escuro.
  Seletor de tema e preferência persistida intactos.
- **Componentes base**: botão em pílula com alvo de 48px e indicador
  de carregamento quando `busy`; campo com raio de 20px e 48px; chip
  de status por categoria (cor + ícone + texto); card base; tile
  colorido de ação; navegação inferior e lateral com item ativo em
  pílula pastel da categoria "pronto".
- **Tela Início** fiel aos frames claro/escuro: eyebrow, headline,
  número-herói sobre o fundo de marca, tiles Importar / Diagnóstico /
  Priorizar e card da última importação com chip de status e barra de
  registros aceitos. Só dados reais: com lista calculada o herói é
  quem pode ser abordado; sem lista, é o total da base sem prometer
  abordáveis; sem base, convida a importar. Horários no fuso da
  organização; navegação com sinal de carregamento.

## Fora desta fatia

Demais telas (lista priorizada, importação, diagnóstico, detalhe do
lead, login) seguem nas fatias seguintes da ordem aprovada; elas já
herdam tokens, botão, campo e navegação novos, mas o redesenho tela a
tela ainda não foi feito. Nenhuma mudança de backend, contrato, RLS,
regra de negócio ou cobrança. Itens e rótulos da navegação não
mudaram (a decisão "Leads" × "Contatos" continua pendente), por isso
o rótulo da barra inferior segue pequeno para caber inteiro em 320px
com 5 itens.

## Acessibilidade

- Contraste de texto >= 4.5:1 nos dois temas, categorias inclusas,
  travado por `apps/web/test/design-tokens.test.ts`, que lê os tokens
  do CSS real. Indicador de foco >= 3:1 também travado no mesmo
  teste: dentro do hero (`.fundo-marca`) o contorno usa a cor sobre a
  marca — o padrão tinha só 1,71:1 sobre o hero claro — e o botão
  primário soma anel interno escuro contra o menta de ação.
- Status nunca comunicado só por cor: chip junta cor, ícone e texto.
- Alvos de toque dos componentes base e da navegação >= 48px
  (`apps/web/test/touch-targets.test.ts`); campos com fonte de 16px
  contra o zoom automático do Safari iOS.
- Sem overflow horizontal no celular: grade de tiles em 3 colunas com
  `minmax(0, 1fr)` implícito do grid e textos que quebram; a
  conferência visual tela a tela contra os frames, claro e escuro no
  aparelho, é a etapa final da ordem aprovada.
