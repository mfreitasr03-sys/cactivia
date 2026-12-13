# Segurança, privacidade e governança

> Status: **proposta para aprovação**. Este documento não é parecer jurídico; itens de LGPD dependem de validação jurídica (**[PD-01]**, **[PD-13]**).

## 1. Multi-tenancy e isolamento

- `organization_id` obrigatório em toda tabela de negócio (ADR-004).
- **RLS habilitado em todas as tabelas** do schema da aplicação; política padrão nega tudo.
- Sessão de banco recebe o tenant por transação (`set_config('app.organization_id', …, true)`), e as políticas comparam com ele; para requisições de usuário, a política também confere vínculo em `memberships`.
- O worker usa papel de banco **sem** `BYPASSRLS`. A chave de serviço do Supabase só é usada em migrações e tarefas administrativas explícitas.
- Storage: caminhos prefixados por `organization_id` com políticas equivalentes.
- **Testes de isolamento em CI**: para cada tabela, usuário da org A não lê, altera nem apaga dados da org B.

### 1.1 Fronteira de contexto (Etapa 1)

| Função | Define | Verifica | Quem pode usar |
|---|---|---|---|
| `withMember(db, { organizationId, userId }, fn)` | Organização + usuário | Membership e organização **ativas**, com trava `FOR SHARE` até o fim da transação | Requisições de usuário |
| `withUser(db, userId, fn)` | Só usuário | — (lê apenas as próprias memberships e organizações) | Seletor de organização |
| `withTenant(db, organizationId, fn)` | Só organização (usuário opcional) | **Nada** | Worker e fluxos de sistema listados em `WITH_TENANT_ALLOWED` (`eslint.config.mjs`) |

- O banco confia na organização e no usuário que o código coloca na transação; ele não autentica ninguém. A identidade vem da **sessão verificada** na web (PR 3 da Etapa 1), e só então é passada a `withMember`.
- A regra de lint `no-restricted-imports` impede usar `withTenant` fora dos locais aprovados. Ela organiza o código e evita erros; **não substitui** autenticação nem a verificação de membership.
- Novo uso legítimo de `withTenant` (ex.: aceite de convite antes de existir membership) entra na lista com justificativa, arquivo a arquivo.
- Usos aprovados nos serviços de tenancy: `packages/core/src/tenancy/organizations.ts` (criação, antes de existir membership) e `packages/core/src/tenancy/invitations.ts` (aceite, antes de o usuário ser membro).
- Auditoria: ator `user` só pelo papel `retorna_app`, e precisa ser o usuário da transação; ator `system` só pelo papel `retorna_worker`.

## 2. Autenticação e autorização

- Supabase Auth; a exigência de `aal2` para `owner`/`admin` existe no código, mas **cadastro e recuperação de MFA estão [PENDENTES]** — sem eles, ligar a exigência em staging/produção é recusado na validação de ambiente.
- Autorização verificada no servidor por papel (`owner`, `admin`, `operator`, `sales`, `viewer` — **[PD-10]**).
- Ações críticas exigem `admin`: alterar supressão, limites, nível de autonomia, credenciais de canal, retomar após kill switch.
- Sessões com expiração; revogação ao remover membro.

### 2.0 Autenticação web (Etapa 1)

| Item | Implementação |
|---|---|
| Provedor | Supabase Auth (`@supabase/ssr`), **somente no servidor**: não há cliente Supabase no navegador (lint) |
| Identidade | Só da sessão verificada: `getClaims()` (assinatura e expiração); `getUser()` em **toda alteração** (sessão encerrada, usuário bloqueado ou excluído falham). `getSession()` é proibido no servidor (lint) |
| Cookies | `httpOnly`, `SameSite=Lax`, `Path=/`, `Secure` sob https (produção exige https); toda resposta autenticada com `Cache-Control: private, no-store` |
| Renovação | `apps/web/proxy.ts` (Next 16) chama `getClaims()` em toda requisição; cookies renovados vão para a requisição e para a resposta |
| Login | Senha (mín. 12) com e-mail confirmado; magic link. Mensagens genéricas (sem enumeração de contas). Links de e-mail usam `token_hash` → `/auth/confirm` (redireciona só para caminho interno) |
| Logout | `signOut({ scope: 'local' })`: revoga o refresh token e limpa os cookies; cookies antigos não autorizam alterações |
| CSRF | `POST`/`PATCH`/`DELETE` exigem `Origin` igual a `APP_BASE_URL` |
| Autorização | `requireUser` (quem é) separado de `requireMember` (membership ativa via `withMember` + MFA) e das permissões dos serviços |
| E-mail confirmado | Exigido para criar organização e aceitar convite |
| Lista permitida | `ORG_CREATION_ALLOWED_EMAILS`, só configuração do servidor |
| MFA | `AUTH_REQUIRE_MFA_FOR_ADMINS` (obrigatória, `true`/`false`): exige `aal2` de owner/admin. **Manter `false` até existir cadastro e recuperação de MFA** |
| Chaves | Somente a chave publicável; a validação de ambiente recusa chave de serviço e um teste varre o código |
| Erros | 401 sem sessão; 404 sem acesso à organização (não revela existência); 403 permissão/MFA/e-mail não confirmado; 409 conflitos (`concurrent_modification` com `retry`) |

### 2.1 Permissões de membros (Etapa 1)

Matriz central em `packages/core/src/tenancy/permissions.ts` (`can`, `canAssignRole`, `canManageMember`), aplicada nos serviços, nunca só na interface.

| Papel | Ver membros | Convidar | Alterar papel | Remover | Pode atribuir | Pode gerenciar membro com papel |
|---|---|---|---|---|---|---|
| `owner` | ✅ | ✅ | ✅ | ✅ | todos | todos |
| `admin` | ✅ | ✅ | ✅ | ✅ | todos exceto `owner` | todos exceto `owner` |
| `operator`, `sales`, `viewer` | ✅ | — | — | — | — | — |

Regras dos serviços (`packages/core/src/tenancy`):
- **Identidade:** os serviços recebem o usuário já verificado (sessão no servidor, PR 3). Organização, papel e usuário-alvo vindos do cliente são validados (formato, membership via `withMember`, papel na lista).
- **Criação de organização:** só e-mails da lista permitida (recebida como parâmetro); o id é gerado no servidor; organização, membership `owner` e auditoria na mesma transação.
- **Convites:** token aleatório de 256 bits, devolvido uma única vez; o banco guarda só o SHA-256; validade de 7 dias; novo convite para o mesmo e-mail revoga o pendente. Aceite exige o e-mail da sessão igual ao do convite, trava a linha (`FOR UPDATE`) e é de uso único; repetir pelo mesmo usuário não tem efeito.
- **Último owner:** alterações de papel e remoções travam (`FOR UPDATE`) as memberships `owner` ativas antes de decidir; a organização nunca fica sem owner ativo. Bloqueio mútuo entre operações concorrentes é cancelado pelo Postgres e vira `concurrent_modification` (a operação pode ser repetida).
- **Auditoria:** cada operação bem-sucedida grava exatamente um evento (`organization.created`, `invitation.created`, `invitation.accepted`, `member.role_changed`, `member.removed`) na mesma transação; falha desfaz tudo. Metadados só com ids e papéis, nunca tokens.

### 2.2 Telas de autenticação e organização (Etapa 1)

Rotas: `/entrar`, `/cadastro`, `/convite`, `/organizacoes`, `/o/[orgId]`, `/o/[orgId]/membros`, `/conta`; `/` só resolve o destino.

| Tema | Regra |
|---|---|
| Validação por página | Cada página privada valida no servidor (`requireSessionPage`/`requireMemberPage`, `getClaims` + `withMember`); sem acesso à organização → 404. A interface esconde controles, mas quem decide é o serviço |
| Cache | Páginas privadas e `/` com `Cache-Control: no-store` (proxy); páginas dinâmicas; nada de dados de organização em cache compartilhado |
| Raiz `/` | Resolvida no navegador: convite pendente na aba → `/convite`; sem sessão → `/entrar`; exatamente uma organização ativa → `/o/[id]`; senão `/organizacoes`; erro → nova tentativa |
| Token do convite | Só no fragmento (`/convite#o=…&t=…`), que não vai ao servidor nem ao `Referer`; removido da barra ao abrir. Guardado em `sessionStorage` (`retorna.convite`, 30 min), nunca em `localStorage` ou cookie |
| Limpeza do convite | Removido no aceite, em erro definitivo (inválido, expirado, usado, revogado), ao descartar, ao expirar e no logout. Mantido em e-mail diferente (com "Trocar de conta") e e-mail não confirmado |
| Link de convite | Exibido uma única vez para cópia; sem envio por e-mail nesta etapa |
| Cabeçalhos | `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `nosniff` |
| Navegador | Sem cliente Supabase no navegador; só chamadas às rotas da própria aplicação; 401 leva a `/entrar?next=` |

## 3. Segredos e credenciais

- Nunca no repositório; `.env.example` só com nomes.
- Credenciais de canais por organização guardadas em cofre (ex.: Supabase Vault) e referenciadas por `credentials_ref`.
- Rotação documentada; logs nunca imprimem segredos ou tokens.

## 4. Proteção de dados pessoais (LGPD)

| Tema | Abordagem proposta |
|---|---|
| Papéis | Empresa cliente = **controladora**; CactivIA = **operadora**. Contrato (DPA) define instruções |
| Base legal para contato | Definida pela controladora por campanha/canal **[PD-01]**; o sistema registra a base informada |
| Minimização | Importar só colunas mapeadas; dados sensíveis só se mapeados e marcados (§4.3); prompts com o mínimo necessário **[PD-15]** |
| Direitos do titular | Exclusão física dos dados pessoais do contato (Etapa 2, D12), retendo só o HMAC de supressão (§4.2) pelo prazo da justificativa jurídica; exportação em etapa posterior |
| Opt-out | Link/palavra-chave em toda mensagem; processamento imediato e auditado |
| Retenção | Prazos configuráveis **[PD-13]**; expurgo por job. Provisório: arquivo bruto e staging de importação, 30 dias após a conclusão |
| Transferência internacional | Uso de LLMs fora do Brasil documentado e informado à controladora **[PD-08]** |
| Registro de operações | `audit_log` + `ai_invocations` |
| Incidentes | Procedimento de resposta e notificação a definir antes de produção |

### 4.1 Evidências de autorização para comunicação

**Princípio:** relacionamento comercial anterior **não** autoriza automaticamente qualquer envio. Ele é contexto; a permissão é um registro próprio, por destino, canal e finalidade.

Tabela `communication_permissions` (somente inserção — mudanças geram novo registro):

| Campo | Conteúdo |
|---|---|
| `contact_channel_id` | Destino (número/e-mail normalizado) |
| `channel` | `whatsapp`, `email`, `phone` — igual ao canal do destino |
| `purpose` | `commercial_reactivation` ou `service_followup` (lista fechada; nova finalidade exige migração) |
| `legal_basis` | `consent`, `legitimate_interest`, `contract` — **informada pela controladora** (PD-01) |
| `status` | `granted`, `revoked` |
| `source` | Origem: `csv_import`, `crm_sync`, `whatsapp_inbound`, `web_form`, `manual` |
| `evidence` | Referência verificável: coluna/arquivo de importação, id do registro no CRM, texto do consentimento, id da mensagem com autorização explícita |
| `captured_at` | Data em que a autorização foi obtida na origem |
| `recorded_at`, `recorded_by` | Quando e quem registrou na CactivIA |
| `expires_at` | Validade, se houver |
| `revocation_source` | Origem da revogação (resposta de opt-out, botão, pedido do titular, admin); a data é `recorded_at` do registro de revogação |
| `supersedes_id`, `seq` | Cadeia por destino e finalidade; vigente = único registro não substituído ([`etapa-2.md`](../development/etapa-2.md) §10.3) |

Regras:
- O send gate exige permissão `granted`, vigente, para o **canal e a finalidade** da campanha (regras 5 e 11a). Sem registro → `BLOCK (no_permission)`.
- **Importação:** permissão só é criada se houver **evidência verificável**:
  - **por linha** — colunas mapeadas com origem e data da autorização (ex.: id do formulário, data do opt-in, id do registro no CRM); ou
  - **por atestado da empresa cliente**, que é uma **declaração auditável da controladora**, não uma caixa de seleção. Contém: texto de declaração versionado; origem dos contatos; finalidade; base legal; **referência de evidência** (ex.: exportação de registros de consentimento, cláusula contratual, política de captação, id do formulário); escopo (arquivo por hash SHA-256 e linhas abrangidas); identidade e papel `owner`/`admin` do declarante, com reautenticação; data e hora. Sem evidência referenciada, o atestado é recusado.
  - **Vínculos obrigatórios do atestado** (Etapa 2): organização; `import_job` e SHA-256 do arquivo (recusado se divergir do arquivo armazenado); canais e finalidade; base legal; escopo (todas as linhas ou intervalo/filtro declarado); referência de evidência (obrigatória; anexo adiado, P7); versão e hash do texto da declaração; declarante autenticado, com membership ativo e papel efetivo `owner`/`admin` igual ao registrado, reautenticado há no máximo 10 minutos (horário futuro recusado); data e hora do banco. Permissões criadas por atestado apontam para ele (`attestation_id`) e para a linha de origem, e só podem usar canal presente em `channels` do atestado (obrigação do serviço; nenhuma FK garante isso).
  - Atestado sem evidência, colunas ausentes ou evidência inconsistente → contatos importados **sem** permissão (podem ser analisados, não contatados).
  - A CactivIA, como operador, registra e preserva a declaração; a responsabilidade pela veracidade é da controladora, e o atestado é exportável para auditoria.
- **Mensagem recebida** do contato abre janela de atendimento, mas **não** cria permissão para campanhas futuras de reativação. `whatsapp_inbound` só gera concessão com evidência explícita de autorização para a mesma finalidade.
- **Nova concessão após revogação** só com evidência nova e posterior à revogação.
- **Supressão prevalece** sobre concessão até ser substituída de forma explícita e autorizada (cadeia em §4.2).
- **Revogação** prevalece sobre qualquer permissão anterior e gera também entrada em `suppression_entries`, **com o alcance pedido** (canal e finalidade da solicitação registrada). Bloqueio universal só com justificativa registrada: pedido explícito para cessar todo contato, reclamação, determinação legal ou decisão da controladora; pedido ambíguo é tratado como universal até revisão humana (D8, resolve PD-12).
- Evidências exportáveis por contato para atender o titular ou a controladora.

### 4.2 Identificador de supressão (HMAC)

| Tema | Regra |
|---|---|
| Cálculo | `HMAC-SHA256(chave[versão], organization_id ‖ tipo de identificador ‖ valor normalizado)`, com tipo `email` ou `phone` (WhatsApp e telefone do mesmo número geram o mesmo identificador). A organização na entrada impede correlação do mesmo titular entre clientes; o tipo separa e-mail de telefone. O alcance (canal, finalidade) fica em colunas próprias |
| Por que HMAC | Telefones e e-mails têm espaço pequeno: hash simples é reversível por força bruta. Sem a chave, o identificador não revela nem correlaciona o valor |
| Chave | `SUPPRESSION_HMAC_KEYS` (versões `vN`, uma marcada como atual), só no servidor (web e worker), em cofre de segredos; nunca no banco, em logs, no navegador ou em métricas |
| Versão | Cada entrada guarda `key_version`. A verificação calcula o HMAC com todas as versões ativas |
| Rotação | Novas entradas usam a versão atual. Entradas antigas são recalculadas quando o contato ainda existe; após exclusão não há valor para recalcular, então a versão antiga só é aposentada quando todas as entradas dela expirarem (`retain_until`). Chave comprometida → nova versão + revisão das entradas afetadas |
| Retenção | Apenas o necessário para não recontatar quem pediu exclusão ou opt-out, pelo prazo da justificativa jurídica (PD-13, PD-01) |
| Cadeia | Registros imutáveis: substituição por `supersedes_id` preserva a identidade do valor (tipo, HMAC, versão), no máximo um sucessor; **toda** substituição (`block` ou `release`, original pendente de revisão ou não) exige revisor, data e justificativa; `release` encerra só o `block` referenciado, com `channel` e `purpose` exatamente iguais — não existe `release` parcial; mudança de alcance = novo `block` com escopo revisado ([`etapa-2.md`](../development/etapa-2.md) §10.4) |
| Implementação | Esquema no PR 2.3; segredo, cálculo e rotação de chaves no **PR 2.7**, com mecanismo, evidências e testes próprios, sem exceção que dispense auditoria |

### 4.3 Dados sensíveis (Etapa 2, D13)

- Dois níveis em [`etapa-2.md`](../development/etapa-2.md) §8, por coluna (configuração versionada, validação jurídica pendente). Mecanismo principal: **classificação explícita de todas as colunas** no mapeamento — `standard`, `restricted` (informação comercial restrita, só assim entra), `sensitive` (dado pessoal sensível, inclusive saúde: **rejeita a importação**) ou `ignored` (descartada, sem uso). Alertas de cabeçalho são proteção adicional: termo de categoria especial só admite `sensitive` ou `ignored` com justificativa; termo restrito não admite `standard`. O conteúdo das células não é inspecionado: coluna sensível com cabeçalho neutro depende da classificação e da declaração do responsável.
- Minimização: só entram se a coluna for mapeada e marcada. Eventos ficam com `sensitivity = sensitive`; o contato com `has_sensitive_data`.
- Uso restrito: **não** alimentam inferências nem prioridade; estratégia máxima `partial_contextual`; revisão humana obrigatória antes de qualquer abordagem; exibidos com aviso.
- Não vão a prompts de LLM (quando houver, PR 2.10).

### 4.4 Importação de arquivos (Etapa 2)

- Upload em partes por rotas da própria aplicação (sessão + `withMember` + permissão `import`); sem chave de serviço, sem bucket público. Arquivo guardado no banco, sob RLS, com SHA-256 calculado no servidor.
- Limites provisórios: 20 MB e 100 mil linhas; leitura em streaming com memória limitada; codificação e separador detectados, nunca executados.
- Relatórios exportados neutralizam fórmulas (células iniciadas por `=`, `+`, `-`, `@`, tab, CR).
- Idempotência e concorrência conforme [`etapa-2.md`](../development/etapa-2.md) §7: chaves de negócio por lote, transição de linha atômica, unicidades por organização e trava consultiva sobre as chaves de deduplicação.
- O worker recarrega o job dentro do contexto da organização; o id vindo da fila não é confiável por si.

## 5. Governança de comunicação

Aplicada pelo send gate (`autonomy-engine.md` §3): supressão, opt-out, permissões de canal, limites por canal e por organização, janelas de contato, deduplicação, idempotência e pausa imediata. Nenhum nível de autonomia contorna essas regras.

## 6. Auditoria

- `audit_log` somente inserção; registra ator (`user`/`agent`/`system`), ação, entidade, antes/depois.
- Toda mensagem enviada é rastreável: `outbound_message → draft → context_snapshot → ai_invocations → policy_decision`.
- Telas de auditoria filtráveis por campanha, contato e ator.

## 7. Segurança de aplicação

- Validação de entrada com Zod em toda fronteira (API, webhooks, CSV, saída de LLM).
- Webhooks com verificação de assinatura e proteção contra *replay* (timestamp + id único).
- Upload: limite de tamanho, tipo verificado, processamento fora do request.
- Proteção contra *prompt injection* vinda do CRM/respostas: conteúdo externo vai sempre como dado delimitado, nunca como instrução; saídas validadas por schema; LLM não tem ferramentas que executem ações — ações só via regras.
- Cabeçalhos de segurança (CSP com nonce, HSTS, Permissions-Policy) entregues. *Rate limiting* próprio nas rotas de autenticação (por IP+e-mail, antes do Supabase); limite global distribuído e captcha **[PENDENTES]**.
- Dependências verificadas em CI (auditoria de pacotes).

## 8. Confiabilidade

- Retentativas com *backoff* exponencial e limite; falhas definitivas vão para estado `failed` visível.
- Idempotência em importação, envio e webhooks.
- **[PENDENTE — provisionamento de produção]** Backups diários do Postgres (Supabase) e teste de restauração: produção ainda não está provisionada (PD-07/PD-09) e o staging de demonstração (plano gratuito) não tem backup.
