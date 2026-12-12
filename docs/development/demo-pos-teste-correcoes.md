# Correções pós-teste da demonstração

Pacote de correções a partir do roteiro de testes executado 3 vezes na
demonstração (organização com 24 contatos fictícios). Só apresentação e
feedback de navegação: nenhum contrato, schema, RLS, permissão ou regra de
negócio muda.

## Antes → depois

1. **Chip "Todos" em Contatos** não desfazia o filtro de universo: a função
   que montava a URL tinha o filtro atual como parâmetro padrão, e passar
   "sem filtro" caía no padrão. Agora `contactsHref` monta a URL com o
   filtro explícito — "Todos" é ausência de filtro de verdade, e limpar a
   busca mantém o filtro escolhido de forma consistente.
2. **Feedback ao abrir detalhes e filtrar**: itens de contato, candidata,
   importação e lista, chips de filtro e cartões do Início mostram indicador
   de carregamento no próprio item clicado (`PendingLink`, `aria-busy`),
   sem apagar a lista nem a navegação. Buscas mostram "Buscando…" e
   desabilitam o botão.
3. **Recalcular** mantém o estado ocupado até a tela recalculada substituir
   a atual (transição do roteador): "Calculada em" e resultados atualizam
   sem recarregar a página.
4. **Criar lista** não volta a exibir o formulário/"Nenhuma lista ainda"
   enquanto a navegação para a lista criada não conclui.
5. **Busca × Voltar do navegador**: a caixa de busca é remontada quando o
   termo da URL muda, então texto exibido e resultado voltam a coincidir
   (Contatos e lista priorizada).
6. **Horários no fuso da organização** (`lib/dates-ui.ts`): o servidor roda
   em UTC e as telas formatavam sem fuso — a mesma importação aparecia
   14:51 numa tela e 17:51 noutra. Todas as datas exibidas usam o fuso da
   organização (padrão America/Sao_Paulo). "Calculada em" não duplica mais
   a data entre parênteses.
7. **Máscara consistente**: detalhe do contato mascara e-mail/WhatsApp/
   telefone como a lista (a candidata já exibia só valores mascarados).
   Decisão reversível registrada: nenhum valor completo na tela nesta
   fatia, sem revelar por clique.
8. **Início com resumo real**: contatos na base, quantos podem ser
   abordados na lista calculada mais recente (com nome e data do cálculo),
   última importação com estado e aceitos/total. Sem dado, a tela diz que
   ainda não há — nenhum número inventado. Texto antigo ("chegam nas
   próximas etapas") removido.
9. **Diagnóstico legível**: "com problemas" explicado (aceitos já estão na
   base; valores/linhas pediram atenção), descarte de telefone esclarece
   que outro canal (WhatsApp) continua valendo, campo em linguagem
   simples, conta de permissões explicada (por canal × finalidade, pode
   passar do número de contatos; inclui já registradas antes) e limitações
   sem repetição, com mensagens próprias para `no_external_id` e
   `no_reference_date`.
10. **Textos**: "Etapa 2.7" fora da interface, status do negócio traduzido
    (Em aberto/Ganho/Perdido) e valor em pt-BR (`R$ 12.900,00`),
    truncamentos principais com `title`, estado vazio menciona o filtro
    ativo, identificador interno da importação fora da lista.

## Correções da auditoria (antes do merge)

- **"Buscando…" de verdade**: a busca intercepta o envio e navega pelo
  roteador dentro de uma transição — o estado pendente existe até a tela
  nova chegar, com anúncio para leitor de tela. A URL final é idêntica à
  do GET nativo (mesmos parâmetros e ordem, filtro preservado), provado
  em `search-ui.test.ts`.
- **Criar lista sem formulário morto**: se a montagem falhar, o formulário
  destrava com alerta, link para a lista criada e "Tentar montar de novo"
  remontando a mesma lista (sem duplicar; campos travados). Se a abertura
  da lista travar por mais de 8 segundos, destrava com o mesmo link. No
  caminho feliz o anti-flash continua: nada de "Nenhuma lista ainda"
  piscando antes da navegação.

## Limites registrados

- Latência estrutural da demonstração (worker em Virginia, banco em
  São Paulo) não muda nesta fatia; o feedback de carregamento é o que
  estava ao alcance da apresentação.
- Navegação da tela Conta mantida como está.
- Sem conferência visual logada nesta fatia: evidência por código, testes
  de unidade, typecheck, lint, formato e CI. A conferência no aparelho é
  a repetição do roteiro na demonstração após o merge e o redeploy.
