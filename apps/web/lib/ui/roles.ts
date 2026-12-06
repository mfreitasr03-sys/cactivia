import type { MemberRole } from '@retorna/db';

export const ROLE_LABEL: Record<MemberRole, string> = {
  owner: 'Proprietário',
  admin: 'Administrador',
  operator: 'Operador',
  sales: 'Comercial',
  viewer: 'Leitura',
};

export const ROLE_HINT: Record<MemberRole, string> = {
  owner: 'Gerencia tudo, inclusive outros proprietários.',
  admin: 'Convida e gerencia membros, exceto proprietários.',
  operator: 'Opera campanhas (próximas etapas).',
  sales: 'Recebe oportunidades (próximas etapas).',
  viewer: 'Apenas visualiza.',
};

/** Só conforto visual: o servidor decide de fato (matriz em @retorna/core/tenancy). */
export const MANAGER_ROLES: readonly MemberRole[] = ['owner', 'admin'];
