'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/ui/api';
import { errorMessage } from '../../lib/ui/messages';
import {
  clearPendingInvite,
  FINAL_INVITE_ERRORS,
  parseInviteFragment,
  readPendingInvite,
  savePendingInvite,
  type PendingInvite,
} from '../../lib/ui/pending-invite';
import type { ROLE_LABEL } from '../../lib/ui/roles';
import { Alert } from '../ui/alert';
import { Button, buttonClasses } from '../ui/button';
import { LoginForm } from './login-form';
import { SignupForm } from './signup-form';

type State =
  | { kind: 'carregando' }
  | { kind: 'sem-convite'; reason?: string }
  | { kind: 'anonimo'; aguardandoEmail: boolean }
  | { kind: 'autenticado'; email: string; error?: string; mismatch?: boolean; busy?: boolean };

/**
 * Aceite de convite. O token chega no fragmento (#o=…&t=…), vai para o
 * sessionStorage desta aba e sai da barra de endereço. Sem sessão, o login ou o
 * cadastro acontece aqui; links de e-mail abertos em outra aba são detectados
 * quando esta aba volta ao foco.
 */
export function InviteFlow() {
  const [state, setState] = useState<State>({ kind: 'carregando' });
  const [invite, setInvite] = useState<PendingInvite | null>(null);
  const [tab, setTab] = useState<'entrar' | 'cadastro'>('entrar');

  const check = useCallback(async () => {
    const pending = readPendingInvite(window.sessionStorage);
    setInvite(pending);
    if (!pending) return setState({ kind: 'sem-convite' });
    const me = await api<{ user: { email: string } }>('/api/me', { redirectOn401: false });
    if (me.ok) setState({ kind: 'autenticado', email: me.data.user.email });
    else if (me.status === 401)
      setState((s) => (s.kind === 'anonimo' ? s : { kind: 'anonimo', aguardandoEmail: false }));
    else setState({ kind: 'sem-convite', reason: errorMessage(me.error) });
  }, []);

  useEffect(() => {
    const fromLink = parseInviteFragment(window.location.hash);
    if (fromLink) savePendingInvite(window.sessionStorage, fromLink);
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
    void check();
  }, [check]);

  // Link de e-mail aberto em outra aba: ao voltar para esta, confere a sessão de novo.
  useEffect(() => {
    if (state.kind !== 'anonimo') return;
    const onVisible = () => document.visibilityState === 'visible' && void check();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [state.kind, check]);

  async function accept() {
    if (!invite || state.kind !== 'autenticado') return;
    setState({ ...state, busy: true, error: undefined, mismatch: false });
    const r = await api<{ organizationId: string; role: keyof typeof ROLE_LABEL }>(
      '/api/invitations/accept',
      {
        method: 'POST',
        body: { organizationId: invite.o, token: invite.t },
      },
    );
    if (r.ok) {
      clearPendingInvite(window.sessionStorage);
      return window.location.assign(`/o/${r.data.organizationId}`);
    }
    if (FINAL_INVITE_ERRORS.has(r.error)) {
      clearPendingInvite(window.sessionStorage);
      return setState({ kind: 'sem-convite', reason: errorMessage(r.error) });
    }
    setState({
      ...state,
      busy: false,
      error: errorMessage(r.error),
      mismatch: r.error === 'invitation_email_mismatch',
    });
  }

  async function switchAccount() {
    // Sai da conta atual sem apagar o convite pendente.
    await api('/auth/logout', { method: 'POST', body: {}, redirectOn401: false });
    setState({ kind: 'anonimo', aguardandoEmail: false });
  }

  function cancel() {
    clearPendingInvite(window.sessionStorage);
    setState({ kind: 'sem-convite', reason: 'Convite descartado nesta aba.' });
  }

  if (state.kind === 'carregando')
    return <p className="text-tinta-suave">Verificando o convite…</p>;

  if (state.kind === 'sem-convite') {
    return (
      <div className="space-y-5">
        <Alert tone="aviso">
          {state.reason ?? 'Este link de convite é inválido ou já expirou nesta aba.'}
        </Alert>
        <p className="text-tinta-suave">
          Peça a quem convidou um novo link. Se você já faz parte de uma organização, é só entrar.
        </p>
        {/* Recarga total de propósito: recuperação sai de qualquer estado quebrado. */}
        <a href="/" className={buttonClasses('secundario')}>
          Ir para a CactivIA
        </a>
      </div>
    );
  }

  if (state.kind === 'autenticado') {
    return (
      <div className="space-y-5">
        {state.error ? <Alert tone="erro">{state.error}</Alert> : null}
        <p>
          Você está entrando como <strong>{state.email}</strong>. Ao aceitar, você passa a fazer
          parte da organização que enviou o convite.
        </p>
        <div className="flex flex-col gap-3 sm:flex-row">
          <Button onClick={accept} busy={state.busy} className="sm:flex-1">
            {state.busy ? 'Aceitando…' : 'Aceitar convite'}
          </Button>
          {state.mismatch ? (
            <Button variant="secundario" onClick={switchAccount} className="sm:flex-1">
              Trocar de conta
            </Button>
          ) : (
            <Button variant="discreto" onClick={cancel} className="sm:flex-1">
              Descartar
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {state.aguardandoEmail ? (
        <div className="space-y-4">
          <Alert tone="info">
            Abra o link que enviamos por e-mail. Depois, volte para esta aba: o convite continua
            guardado aqui.
          </Alert>
          <Button variant="secundario" onClick={() => void check()} className="w-full">
            Já abri o link, continuar
          </Button>
        </div>
      ) : null}
      <div
        role="tablist"
        aria-label="Como você quer continuar"
        className="grid grid-cols-2 rounded-[var(--radius-campo)] border border-linha bg-superficie p-1"
      >
        {(['entrar', 'cadastro'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`min-h-12 rounded-[4px] text-sm font-semibold ${tab === t ? 'bg-petroleo text-sobre-acento' : 'text-tinta-suave hover:text-tinta'}`}
          >
            {t === 'entrar' ? 'Já tenho conta' : 'Criar conta'}
          </button>
        ))}
      </div>
      {tab === 'entrar' ? (
        <LoginForm
          onSignedIn={() => void check()}
          onLinkSent={() => setState({ kind: 'anonimo', aguardandoEmail: true })}
        />
      ) : (
        <SignupForm onSent={() => setState({ kind: 'anonimo', aguardandoEmail: true })} />
      )}
      <button
        onClick={cancel}
        className="inline-flex min-h-12 items-center text-sm text-tinta-suave underline-offset-4 hover:underline"
      >
        Descartar convite
      </button>
    </div>
  );
}
