'use client';

import { useState, type FormEvent } from 'react';
import type { MemberRole } from '@retorna/db';
import { api } from '../../lib/ui/api';
import { errorMessage } from '../../lib/ui/messages';
import { buildInviteLink } from '../../lib/ui/pending-invite';
import { ROLE_LABEL } from '../../lib/ui/roles';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';
import { Field, Input, Select } from '../ui/field';

/** Cria convite e mostra o link uma única vez (sem envio de e-mail nesta etapa). */
export function InviteForm({
  orgId,
  assignableRoles,
  initialLink,
}: {
  orgId: string;
  assignableRoles: MemberRole[];
  initialLink?: string;
}) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<MemberRole>('viewer');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(initialLink ?? null);
  const [copied, setCopied] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const r = await api<{ token: string }>(`/api/organizations/${orgId}/invitations`, {
      method: 'POST',
      body: { email, role },
    });
    setBusy(false);
    if (!r.ok) return setError(errorMessage(r.error));
    setLink(buildInviteLink(window.location.origin, orgId, r.data.token));
  }

  if (link) {
    return (
      <div className="space-y-4">
        <Alert tone="aviso">
          Copie o link agora: ele aparece só esta vez. Envie à pessoa convidada; vale por 7 dias e
          só funciona com o e-mail convidado.
        </Alert>
        <Field label="Link do convite">
          <Input readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
        </Field>
        <div className="flex flex-wrap gap-3">
          <Button
            onClick={async () => {
              await navigator.clipboard.writeText(link);
              setCopied(true);
            }}
          >
            {copied ? 'Link copiado' : 'Copiar link'}
          </Button>
          <Button
            variant="discreto"
            onClick={() => {
              setLink(null);
              setCopied(false);
              setEmail('');
              window.location.reload();
            }}
          >
            Convidar outra pessoa
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-5">
      {error ? <Alert tone="erro">{error}</Alert> : null}
      <Field label="E-mail da pessoa">
        <Input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
      </Field>
      <Field label="Papel">
        <Select value={role} onChange={(e) => setRole(e.target.value as MemberRole)}>
          {assignableRoles.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABEL[r]}
            </option>
          ))}
        </Select>
      </Field>
      <Button type="submit" busy={busy} className="w-full">
        {busy ? 'Gerando link…' : 'Gerar link de convite'}
      </Button>
    </form>
  );
}
