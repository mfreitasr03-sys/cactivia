import type { MemberRole } from '@retorna/db';

/** Ações de gestão da organização cobertas pela Etapa 1. */
export const TENANCY_ACTIONS = [
  'member.list',
  'member.invite',
  'member.change_role',
  'member.remove',
] as const;
export type TenancyAction = (typeof TENANCY_ACTIONS)[number];

const ALL = new Set<TenancyAction>(TENANCY_ACTIONS);
/** Membros sem gestão: apenas visualizam a lista de membros. */
const READ_ONLY = new Set<TenancyAction>(['member.list']);

/** Matriz central de permissões (docs/architecture/security.md §2.1). */
const MATRIX: Record<MemberRole, ReadonlySet<TenancyAction>> = {
  owner: ALL,
  admin: ALL,
  operator: READ_ONLY,
  sales: READ_ONLY,
  viewer: READ_ONLY,
};

export function can(role: MemberRole, action: TenancyAction): boolean {
  return MATRIX[role]?.has(action) ?? false;
}

/** Quem pode atribuir (convite ou alteração) o papel `target`. Só owner atribui owner. */
export function canAssignRole(actor: MemberRole, target: MemberRole): boolean {
  if (actor === 'owner') return true;
  if (actor === 'admin') return target !== 'owner';
  return false;
}

/** Quem pode alterar ou remover um membro com papel atual `target`. Só owner mexe em owner. */
export function canManageMember(actor: MemberRole, target: MemberRole): boolean {
  if (actor === 'owner') return true;
  if (actor === 'admin') return target !== 'owner';
  return false;
}
