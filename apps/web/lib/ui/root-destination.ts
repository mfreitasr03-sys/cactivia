export interface MeResponse {
  organizations: { id: string; status: string; membership_status: string }[];
}

export type RootDecision = { kind: 'navigate'; to: string } | { kind: 'error' };

/**
 * Decide o destino da raiz "/" no cliente, nesta ordem: convite pendente na aba;
 * sem sessão; uma organização ativa; nenhuma ou várias.
 */
export function resolveRootDestination(
  hasPendingInvite: boolean,
  me: { status: number; body?: MeResponse } | null,
): RootDecision {
  if (hasPendingInvite) return { kind: 'navigate', to: '/convite' };
  if (!me || me.status === 0 || me.status >= 500) return { kind: 'error' };
  if (me.status === 401) return { kind: 'navigate', to: '/entrar' };
  if (me.status !== 200 || !me.body) return { kind: 'error' };
  const active = me.body.organizations.filter(
    (o) => o.status === 'active' && o.membership_status === 'active',
  );
  if (active.length === 1) return { kind: 'navigate', to: `/o/${active[0]!.id}` };
  return { kind: 'navigate', to: '/organizacoes' };
}
