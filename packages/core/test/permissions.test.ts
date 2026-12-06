import { describe, expect, it } from 'vitest';
import { MEMBER_ROLES, type MemberRole } from '@retorna/db';
import {
  can,
  canAssignRole,
  canManageMember,
  TENANCY_ACTIONS,
  type TenancyAction,
} from '../src/tenancy';

// Tabela esperada explícita (não derivada da implementação).
const EXPECTED_CAN: Record<MemberRole, TenancyAction[]> = {
  owner: ['member.list', 'member.invite', 'member.change_role', 'member.remove'],
  admin: ['member.list', 'member.invite', 'member.change_role', 'member.remove'],
  operator: ['member.list'],
  sales: ['member.list'],
  viewer: ['member.list'],
};
const EXPECTED_ASSIGN: Record<MemberRole, MemberRole[]> = {
  owner: ['owner', 'admin', 'operator', 'sales', 'viewer'],
  admin: ['admin', 'operator', 'sales', 'viewer'],
  operator: [],
  sales: [],
  viewer: [],
};

describe('matriz de permissões', () => {
  for (const role of MEMBER_ROLES) {
    for (const action of TENANCY_ACTIONS) {
      const allowed = EXPECTED_CAN[role].includes(action);
      it(`${role} ${allowed ? 'PODE' : 'NÃO pode'} ${action}`, () => {
        expect(can(role, action)).toBe(allowed);
      });
    }
  }

  for (const actor of MEMBER_ROLES) {
    for (const target of MEMBER_ROLES) {
      const allowed = EXPECTED_ASSIGN[actor].includes(target);
      it(`${actor} ${allowed ? 'atribui' : 'NÃO atribui'} e ${allowed ? 'gerencia' : 'NÃO gerencia'} ${target}`, () => {
        expect(canAssignRole(actor, target)).toBe(allowed);
        expect(canManageMember(actor, target)).toBe(allowed);
      });
    }
  }

  it('papel desconhecido não tem permissão', () => {
    expect(can('root' as MemberRole, 'member.invite')).toBe(false);
  });
});
