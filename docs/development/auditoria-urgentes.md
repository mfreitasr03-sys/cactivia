# Auditoria minuciosa — urgentes

Correção cirúrgica dos três itens urgentes da auditoria minuciosa de
2026-12-13, sem alterar fundação, contratos, RLS, schema ou regras além
do defeito. As PRs #52 (Pacote B) e #54 (segurança das telas), abertas
na mesma data, não cobriam estes três itens por completo: o Pacote B
restringe o release a owner/admin com reautenticação, mas ainda permitia
liberar block `erasure`; a PR #54 não punha teto de JSON nas rotas de
supressão; nenhuma tratava o deadlock de pool.

## 1. Deadlock de pool na publicação da fila (item 2.1)

- **Motivo:** `ensureImportEnqueued` segura uma conexão do pool na
  transação (`withMember`/`withTenant`) e chamava
  `publisher.getJobById`, que lia `pgboss.job` pelo mesmo pool. Com
  todas as conexões ocupadas por transações esperando essa leitura, a
  instância travava para todas as rotas, sem timeout.
- **Razão da correção:** a leitura passa a reusar a conexão da própria
  transação (`getJobById(id, tx)`), eliminando a espera circular sem
  mudar semântica, isolamento ou o contrato de publicação. O parâmetro
  é opcional para os dublês de teste existentes.
- **Prova:** guarda unitária `apps/web/test/auditoria-urgentes.test.ts`
  (toda chamada dentro da transação passa `tx`; a implementação web
  executa no `tx`). Reprodução com pool pequeno fica como teste de
  integração futuro; o desenho não depende mais de conexão extra.

## 2. Release de supressão não ressuscita excluído (item 3.1)

- **Motivo:** `releaseSuppressionBlock` não distinguia
  `reason='erasure'`: qualquer papel de supressão podia liberar o block
  `erasure all/all` e a reimportação ressuscitava o contato excluído,
  anulando a garantia anti-ressurreição D12. A criação manual também
  aceitava `reason='erasure'`, forjando o motivo exclusivo da exclusão.
- **Razão da correção:** block `erasure` não tem release manual
  (403 `forbidden` para qualquer papel), não pode ser substituído por
  block mais estreito e não pode ser criado manualmente — nem pelo
  serviço nem pela rota. Blocks de outros motivos seguem liberáveis
  como antes. Exceção futura, se existir, exige fluxo próprio aprovado.
- **Prova:** testes de integração atualizados — supressão (release e
  criação manual proibidos, `ensure` reutiliza o vigente), exclusão
  (D12 reutiliza sem sucessor) e consolidação (cenário 9: release
  proibido e reimportação segue `erasure_suppressed`).

## 3. Teto de JSON nas rotas de supressão (resíduo do Pacote A)

- **Motivo:** as duas rotas de supressão liam o corpo com
  `request.json()` direto, sem teto de tamanho nem exigência de
  Content-Type — corpo arbitrário era lido inteiro em memória por
  membro autenticado, furando o teto que o Pacote A pôs nas demais.
- **Razão da correção:** usar o `readJson` já existente (64 KiB no
  stream, 413 no estouro, 415 sem `application/json`), preservando o
  `400 invalid_input` para JSON inválido ou fora do schema.
- **Prova:** guarda unitária (rotas usam `readJson`, nunca
  `request.json()`) e os testes existentes de `readJson` em
  `apps/web/test/http.test.ts`.
