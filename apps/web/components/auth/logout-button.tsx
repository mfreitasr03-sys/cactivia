'use client';

import { useState } from 'react';
import { api } from '../../lib/ui/api';
import { clearPendingInvite } from '../../lib/ui/pending-invite';
import { Button } from '../ui/button';

/** Sai da conta: encerra a sessão, apaga convite pendente da aba e faz navegação completa. */
export function LogoutButton({ variant = 'secundario' }: { variant?: 'secundario' | 'discreto' }) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant={variant}
      busy={busy}
      onClick={async () => {
        setBusy(true);
        await api('/auth/logout', { method: 'POST', body: {}, redirectOn401: false });
        clearPendingInvite(window.sessionStorage);
        window.location.assign('/entrar');
      }}
    >
      {busy ? 'Saindo…' : 'Sair'}
    </Button>
  );
}
