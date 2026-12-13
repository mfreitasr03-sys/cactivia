'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/ui/api';
import { errorMessage } from '../../lib/ui/messages';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';
import { Field, Input } from '../ui/field';

interface MfaStateView {
  aal: 'aal1' | 'aal2' | null;
  stepUpRequired: boolean;
  factors: { id: string; status: 'verified' | 'unverified' }[];
}

interface EnrollView {
  factorId: string;
  qrCode: string;
  secret: string;
}

/**
 * Verificação em duas etapas (TOTP) da própria conta: cadastrar com QR
 * ou chave manual, confirmar com o código, verificar a sessão (step-up)
 * e remover. O segredo só aparece durante o cadastro.
 */
export function MfaSettings() {
  const [state, setState] = useState<MfaStateView | null>(null);
  const [enroll, setEnroll] = useState<EnrollView | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await api<MfaStateView>('/api/me/mfa');
    if (r.ok) setState(r.data);
    else setError(errorMessage(r.error));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const verified = state?.factors.find((f) => f.status === 'verified');

  async function startEnroll() {
    setBusy(true);
    setError(null);
    setDone(null);
    const r = await api<EnrollView>('/api/me/mfa/enroll', { method: 'POST', body: {} });
    setBusy(false);
    if (!r.ok) return setError(errorMessage(r.error));
    setEnroll(r.data);
    setCode('');
  }

  async function verify(factorId: string, success: string) {
    setBusy(true);
    setError(null);
    const r = await api<MfaStateView>('/api/me/mfa/verify', {
      method: 'POST',
      body: { factorId, code },
    });
    setBusy(false);
    if (!r.ok) return setError(errorMessage(r.error));
    setState(r.data);
    setEnroll(null);
    setCode('');
    setDone(success);
  }

  async function unenroll(factorId: string) {
    setBusy(true);
    setError(null);
    const r = await api<MfaStateView>('/api/me/mfa/unenroll', {
      method: 'POST',
      body: { factorId },
    });
    setBusy(false);
    if (!r.ok) return setError(errorMessage(r.error));
    setState(r.data);
    setDone('Verificação em duas etapas removida.');
  }

  return (
    <div>
      <h2 className="text-lg font-bold">Verificação em duas etapas</h2>
      <p className="mt-1 mb-4 text-tinta-suave">
        Código de 6 dígitos do aplicativo autenticador, além da senha.
      </p>
      <div className="space-y-4">
        {error ? <Alert tone="erro">{error}</Alert> : null}
        {done ? <Alert tone="sucesso">{done}</Alert> : null}
        {state === null && !error ? <p className="text-tinta-suave">Carregando…</p> : null}

        {state && !verified && !enroll ? (
          <>
            <p>Ainda não está ativa nesta conta.</p>
            <Button type="button" busy={busy} onClick={() => void startEnroll()}>
              Ativar verificação em duas etapas
            </Button>
          </>
        ) : null}

        {enroll ? (
          <div className="space-y-4">
            <p>
              Escaneie o QR Code no aplicativo autenticador ou digite a chave manual. Depois
              confirme com o código de 6 dígitos.
            </p>
            {/* QR gerado pelo Supabase Auth (SVG data URI) só para esta conta. */}
            <img
              src={enroll.qrCode}
              alt="QR Code para cadastrar a verificação em duas etapas"
              width={192}
              height={192}
              className="rounded-[var(--radius-campo)] border border-linha bg-white p-2"
            />
            <Field label="Chave manual" hint="Guarde em local seguro; ela não aparece de novo.">
              <Input readOnly value={enroll.secret} autoComplete="off" />
            </Field>
            <Field label="Código de 6 dígitos">
              <Input
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </Field>
            <Button
              type="button"
              busy={busy}
              onClick={() => void verify(enroll.factorId, 'Verificação em duas etapas ativada.')}
            >
              Confirmar ativação
            </Button>
          </div>
        ) : null}

        {state && verified && !enroll ? (
          <div className="space-y-4">
            <p>
              Ativa nesta conta.
              {state.aal === 'aal2'
                ? ' Esta sessão já está verificada.'
                : ' Esta sessão ainda não foi verificada com o código.'}
            </p>
            {state.stepUpRequired ? (
              <>
                <Field label="Código de 6 dígitos">
                  <Input
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                </Field>
                <Button
                  type="button"
                  busy={busy}
                  onClick={() => void verify(verified.id, 'Sessão verificada.')}
                >
                  Verificar esta sessão
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant="perigo"
                busy={busy}
                onClick={() => void unenroll(verified.id)}
              >
                Remover verificação em duas etapas
              </Button>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
