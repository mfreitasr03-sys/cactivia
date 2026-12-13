/** Códigos de erro da API → mensagens em português (sem detalhes internos). */
const MESSAGES: Record<string, string> = {
  unauthenticated: 'Sua sessão terminou. Entre novamente.',
  invalid_credentials: 'E-mail ou senha incorretos, ou e-mail ainda não confirmado.',
  weak_password: 'Senha fraca. Use pelo menos 12 caracteres.',
  invalid_input: 'Confira os dados informados.',
  invalid_json: 'Não foi possível enviar os dados. Tente novamente.',
  origin_mismatch: 'Requisição recusada por segurança. Recarregue a página.',
  rate_limited: 'Muitas tentativas. Aguarde alguns minutos e tente de novo.',
  email_not_confirmed: 'Confirme seu e-mail pelo link que enviamos e tente de novo.',
  mfa_required: 'Esta ação exige verificação em duas etapas. Verifique a sessão na tela Conta.',
  invalid_code: 'Código incorreto ou expirado. Confira o aplicativo autenticador e tente de novo.',
  factor_not_found: 'Cadastro de verificação não encontrado. Comece de novo.',
  already_enrolled: 'A verificação em duas etapas já está ativa nesta conta.',
  reauth_required:
    'Por segurança, entre novamente e repita esta ação em até 10 minutos após o login.',
  mfa_unavailable: 'Verificação em duas etapas indisponível agora. Tente novamente em instantes.',
  forbidden: 'Seu papel não permite esta ação.',
  not_found: 'Organização não encontrada ou sem acesso.',
  org_creation_not_allowed: 'Seu e-mail não está autorizado a criar organizações. Peça um convite.',
  member_not_found: 'Membro não encontrado nesta organização.',
  already_member: 'Esta pessoa já é membro da organização.',
  last_owner: 'A organização precisa de outro proprietário antes desta alteração.',
  invitation_invalid: 'Convite inválido. Peça um novo convite.',
  invitation_expired: 'Este convite expirou. Peça um novo convite.',
  invitation_used: 'Este convite já foi usado.',
  invitation_revoked: 'Este convite foi substituído por um mais recente.',
  invitation_email_mismatch: 'Este convite foi enviado para outro e-mail.',
  concurrent_modification: 'Outra alteração aconteceu ao mesmo tempo. Tente novamente.',
  internal_error: 'Algo deu errado do nosso lado. Tente novamente em instantes.',
  network_error: 'Sem conexão com o servidor. Verifique sua internet e tente novamente.',
};

export function errorMessage(code: string | undefined): string {
  return (code && MESSAGES[code]) || MESSAGES.internal_error!;
}
