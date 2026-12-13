# Correção de telas e latência (auditoria de telas, etapa 1)

Frente visual/latência da auditoria de telas pedida por Marlon em
2026-12-13 ("corrigir tudo, incluindo segurança"; a frente de
segurança é separada). Só `apps/web` — nenhum contrato, RLS, regra de
negócio ou backend tocado; Pacote B (banco/filas) segue em branch
própria sem conflito de arquivos.

## O que mudou, com motivo e razão

- **Navegação principal SPA com prefetch e feedback (A1/M2).** A casca
  (lateral, inferior, marca, trocar de organização), paginação, Voltar,
  lista de organizações e links das telas de autenticação usavam
  `<a href>` ou `Link` comum: cada toque recarregava HTML + JS + tema +
  sessão, sem sinal de clique — a ação mais frequente do app era a que
  mais parecia "sistema lento". Agora tudo usa `PendingLink`
  (navegação interna, indicador + "Carregando…" textual) com prefetch
  no padrão automático do Next: em rota dinâmica ele baixa só o
  esqueleto de carregamento e o layout compartilhado, não o RSC
  completo de cada rota/lista/organização visível. Recargas totais
  intencionais foram mantidas: troca de sessão (login, logout, aceitar
  convite, criar organização) e links de recuperação para `/` (erro de
  segmento, convite inválido, 404), para sair de qualquer estado
  quebrado do cliente em vez de navegar por cima dele.
- **Carregamento dentro da casca e erro por segmento (M1).** O único
  `loading` era um texto solto e a navegação sumia na troca de tela.
  Esqueleto com a forma da casca (cabeçalho + navegação inferior) em
  organização, conta, organizações e autenticação; `error` boundary
  recuperável (tentar de novo / início) na raiz e nesses segmentos.
- **Início em uma consulta agregada (A2).** A página abria quatro
  serviços em paralelo, cada um com transação própria, buscando listas
  inteiras para usar uma contagem ou o primeiro item. Agora
  `lib/home-summary.ts` traz os mesmos números em uma transação e uma
  consulta, sob `withMember` + RLS. Restam duas transações na página
  (membership + resumo).
- **Raiz resolvida no servidor (A3).** `/` era cascata no cliente
  (hidratar → consultar sessão → navegar → carregar). O servidor decide
  o destino; um script inline com nonce só confere o convite pendente
  na aba (sessionStorage, nunca cookie/query/log) e desvia para
  `/convite` quando ele existe, na mesma ordem de antes. Falha no
  servidor cai no resolvedor do cliente com erro e nova tentativa.
- **Manifest, ícones, theme-color e safe-area (M5).** "Adicionar à
  tela inicial" gerava ícone genérico e, sem `viewport-fit=cover`, a
  navegação inferior podia encostar no indicador home do iPhone.
  Manifest standalone, `icon.svg` e `apple-icon` com a marca oficial,
  theme-color por tema do sistema, zoom nunca travado. Sem service
  worker: não é promessa de funcionamento offline.
- **Alvos de 48px fora da fatia 1 do design (M3).** Os 26 `min-h-11`
  (44px) restantes subiram para `min-h-12`, travados por teste que
  varre todas as telas. O rótulo da navegação inferior segue em 10px
  para caber inteiro em 320px com 5 itens (trade-off já registrado).
- **Contrastes e overflow pontuais.** Placeholder sem a opacidade que
  reprovava (2,48:1 → cor cheia, ≥4,5:1); barra de registros aceitos
  em petroleo em vez de menta sobre linha (1,50:1 no claro); botão sem
  `whitespace-nowrap`, quebrando rótulo longo dentro do card em 320px.
- **Movimento reduzido com sinal.** O indicador de carregamento não
  congela mais: gira devagar e vem acompanhado de texto
  "Carregando…" para leitor de tela.

## Região da função — proposta, sem mudança de infraestrutura

O repositório não fixa a região das funções da web (sem `vercel.json`
nem `preferredRegion`) e o banco da demo fica em sa-east-1. Se a função
rodar longe do banco, cada ida-e-volta da página multiplica a latência
— mas a região real do projeto hospedado não foi verificada no painel
nesta fatia, então nada foi alterado. Proposta para decisão de Marlon,
com evidência do painel antes: fixar a região da função perto do
banco (ex.: `gru1`/São Paulo no plano que permitir) e medir antes e
depois nas telas logadas.

## Limites declarados

- Sem conferência visual logada nesta fatia: a prova é teste + build +
  roteiro pós-merge na demo (navegação, temas, tela inicial).
- Emulação por modelo iPhone/Android continua pendente da F4/CI.
- A tipografia das telas não redesenhadas (M4) fecha nas fatias
  seguintes do design, não nesta correção.
