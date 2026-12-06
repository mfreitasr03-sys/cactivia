'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { MemberRole } from '@retorna/db';
import { api } from '../../lib/ui/api';
import { errorMessage } from '../../lib/ui/messages';
import { ROLE_LABEL } from '../../lib/ui/roles';
import { Button } from '../ui/button';
import { Select } from '../ui/field';

export interface MemberRowData {
  userId: string;
  email: string;
  role: MemberRole;
  status: 'active' | 'suspended';
  joinedAt: string;
}

/** Linha de membro. Controles só aparecem para quem pode gerenciar; o servidor decide de fato. */
export function MemberRow({
  orgId,
  member,
  isSelf,
  canManage,
  assignableRoles,
}: {
  orgId: string;
  member: MemberRowData;
  isSelf: boolean;
  canManage: boolean;
  assignableRoles: MemberRole[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const path = `/api/organizations/${orgId}/members/${member.userId}`;

  async function run(init: { method: string; body?: unknown }) {
    setBusy(true);
    setError(null);
    const r = await api(path, init);
    setBusy(false);
    setConfirming(false);
    if (!r.ok) return setError(errorMessage(r.error));
    if (isSelf && init.method === 'DELETE') return window.location.assign('/organizacoes');
    router.refresh();
  }

  const joined = new Date(member.joinedAt).toLocaleDateString('pt-BR');
  return (
    <li className="px-5 py-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold">
            {member.email}
            {isSelf ? (
              <span className="ml-2 text-sm font-normal text-tinta-suave">você</span>
            ) : null}
          </p>
          <p className="text-sm text-tinta-suave">
            Desde {joined}
            {member.status === 'suspended' ? ' · suspenso' : ''}
          </p>
        </div>
        {canManage ? (
          <div className="flex items-center gap-2">
            <Select
              aria-label={`Papel de ${member.email}`}
              value={member.role}
              disabled={busy}
              onChange={(e) => void run({ method: 'PATCH', body: { role: e.target.value } })}
              className="w-44"
            >
              {(assignableRoles.includes(member.role)
                ? assignableRoles
                : [member.role, ...assignableRoles]
              ).map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </Select>
            {confirming ? (
              <>
                <Button variant="perigo" busy={busy} onClick={() => void run({ method: 'DELETE' })}>
                  Confirmar remoção
                </Button>
                <Button variant="discreto" onClick={() => setConfirming(false)}>
                  Cancelar
                </Button>
              </>
            ) : (
              <Button
                variant="discreto"
                onClick={() => setConfirming(true)}
                aria-label={`Remover ${member.email}`}
              >
                Remover
              </Button>
            )}
          </div>
        ) : (
          <span className="text-sm font-semibold text-tinta-suave">{ROLE_LABEL[member.role]}</span>
        )}
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-erro">
          {error}
        </p>
      ) : null}
    </li>
  );
}
