# Auditoria de telas — segurança e governança

Correções da frente segurança/governança da auditoria de telas
(2026-12-13), sem duplicar o Pacote B (banco/filas). Cada item com o
motivo e a razão da correção.

## Correções

1. **Máscara na API de detalhe do contato.** A tela e a lista
   mascaravam e-mail/telefone, mas `GET .../contacts/[contactId]`
   devolvia o canal completo a qualquer papel — a máscara era só
   apresentação. Agora a rota devolve `maskedValue` para todos os
   papéis, igual à tela. Revelar canal completo exige fluxo próprio
   com auditoria, que não existe: **decisão de produto pendente**
   (quem pode revelar, com que registro).
2. **Rate limit próprio de autenticação.** O limite hospedado do
   Supabase enxerga só o IP de saída do servidor: um atacante esgota o
   balde e trava o login de todos. Login/cadastro/magic link/confirm
   têm dois baldes independentes por ação — um por IP do visitante,
   outro por e-mail (balde único IP+e-mail era furável variando o outro
   campo) — aplicados antes do Supabase, com `429` + `Retry-After`. O
   IP vem do cabeçalho que a plataforma define (`x-real-ip`); o
   primeiro `x-forwarded-for` é declarado pelo cliente e forjável.
   Evicção de baldes vencidos/antigos, nunca limpar tudo (limpar
   zerava o limite do próprio atacante). Limite honesto: contador em
   memória por instância — barreira por instância, não limite global
   distribuído (exige armazenamento compartilhado; decisão de
   infraestrutura futura). Captcha segue pendente.
3. **Pré-sequestro de conta.** Cadastro aberto com senha + magic link:
   terceiro cadastra o e-mail da vítima com senha dele; quando a vítima
   entra pelo link e confirma o e-mail, a senha do terceiro continuava
   válida. Correção: se foi o magic link que confirmou o e-mail
   (confirmação recém-feita), a senha anterior é invalidada
   (substituída por valor aleatório) — ela foi definida sem prova de
   posse do e-mail — só quando a conta foi criada muito antes da
   confirmação (>24h): cadastro recente confirmado por magic link é o
   dono trocando de caminho e não perde a senha. Resíduo: pré-sequestro
   confirmado dentro de 24h mantém a senha do terceiro.
   `shouldCreateUser` segue `true` porque o convite
   entra por link sem conta prévia. Resíduo declarado: vítima que
   clica no link de confirmação de cadastro criado por terceiro
   (`flow=signup`) mantém a senha dele; fechar isso exige fluxo de
   definição de senha pós-confirmação (**decisão de produto**).
   A demo com autoconfirm não é afetada (não há etapa de confirmação).
4. **Sessão revalidada onde há PII.** Páginas autenticadas, `GET
   /api/me` e a lista de membros liam só o JWT (`getClaims`): sessão
   revogada lia PII até o token expirar. Agora revalidam no Auth
   (`getUser`); membros exige também e-mail confirmado.
5. **Confirmação de e-mail por POST.** `GET /auth/confirm` autenticava:
   scanner de e-mail consumia o token de uso único e o link era
   login-CSRF. O GET mostra página intersticial; só o POST (Origin
   conferida) chama `verifyOtp`. O `verifyOtp` com `token_hash` exige
   `type=email` nos dois fluxos (o CI provou: `signup`/`magiclink` são
   recusados pelo servidor de Auth); quem distingue cadastro de magic
   link é o parâmetro próprio `flow=signup|magiclink` do template, e
   qualquer outro fluxo (recovery/invite/email_change) é recusado.
   **Ação operacional:** os templates hospedados do Supabase precisam
   do mesmo link (`type=email&flow=...`) — o padrão hospedado pode
   divergir do repositório. Link legado sem `flow` (já enviado) é
   aceito como `magiclink`, o fluxo fail-safe que invalida senha
   pré-sequestro, em vez de trancar quem recebeu o e-mail.
6. **`APP_ENV` × runtime.** Deploy hospedado (sinal `VERCEL_ENV` ou
   `RENDER`) ou base pública fora de localhost com `APP_ENV`
   local/test é recusado na validação de ambiente — subiria com
   https/TLS/cookie/demo-v1 desligados. `NODE_ENV` não é sinal: o e2e
   local roda `next start` com `APP_ENV=test`.
7. **MFA sem armadilha.** Exigir MFA (`AUTH_REQUIRE_MFA_FOR_ADMINS=true`)
   em staging/produção é recusado enquanto não houver
   cadastro/recuperação de MFA — ligaria o bloqueio sem saída para
   owner/admin. Em local/test segue permitido (testes da política).
8. **UUID na borda.** Identificador de rota/corpo que não é UUID
   (contato, job, lista, supressão, membro, organização, fonte/perfil
   de importação, aceite de convite e páginas) vira o mesmo `404` de
   inexistente, nunca `500` de cast no banco.
9. **Governança documental.** README rotula a visão como visão
   (passos de WhatsApp/dashboard marcados como futuros);
   `security.md` marca MFA/rate limit global/backups como pendentes
   onde estavam afirmados no presente; índice de docs completo.

## Fora desta frente

- Pacote B (banco/filas) e frente visual/latência seguem em paralelo.
- Cadastro público aberto sem captcha: decisão de produto (fechar
  cadastro × captcha + limite global).
- Matriz de leitura por papel (PD-10) e reveal de canal: decisões de
  produto registradas acima.
