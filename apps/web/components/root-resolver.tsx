'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/ui/api';
import { readPendingInvite } from '../lib/ui/pending-invite';
import { resolveRootDestination, type MeResponse } from '../lib/ui/root-destination';
import { Alert } from './ui/alert';
import { BrandMark } from './ui/brand';
import { Button } from './ui/button';

/** Raiz "/": decide o destino no cliente (convite na aba → sessão → organizações). */
export function RootResolver() {
  const router = useRouter();
  const [failed, setFailed] = useState(false);

  const resolve = useCallback(async () => {
    setFailed(false);
    const pending = readPendingInvite(window.sessionStorage) !== null;
    let me: { status: number; body?: MeResponse } | null = null;
    if (!pending) {
      const r = await api<MeResponse>('/api/me', { redirectOn401: false });
      me = r.ok ? { status: r.status, body: r.data } : { status: r.status };
    }
    const d = resolveRootDestination(pending, me);
    if (d.kind === 'navigate') router.replace(d.to);
    else setFailed(true);
  }, [router]);

  useEffect(() => {
    void resolve();
  }, [resolve]);

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 px-6 text-center">
      <BrandMark className="h-10 w-10 text-petroleo" />
      {failed ? (
        <div className="max-w-sm space-y-4">
          <Alert tone="erro">Não foi possível carregar sua conta agora.</Alert>
          <Button onClick={() => void resolve()}>Tentar novamente</Button>
        </div>
      ) : (
        <p className="text-tinta-suave" aria-live="polite">
          Carregando…
        </p>
      )}
    </main>
  );
}
