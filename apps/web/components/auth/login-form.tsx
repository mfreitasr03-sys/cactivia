'use client';

import { useState, type FormEvent } from 'react';
import { api } from '../../lib/ui/api';
import { errorMessage } from '../../lib/ui/messages';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';
import { Field, Input } from '../ui/field';

/** Login com senha ou link por e-mail. `onSignedIn` substitui a navegação (usado no convite). */
export function LoginForm({
  next = '/',
  onSignedIn,
  onLinkSent,
}: {
  next?: string;
  onSignedIn?: () => void;
  onLinkSent?: () => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<'senha' | 'link' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkSent, setLinkSent] = useState(false);

  async function signIn(e: FormEvent) {
    e.preventDefault();
    setBusy('senha');
    setError(null);
    const r = await api('/auth/login', {
      method: 'POST',
      body: { email, password },
      redirectOn401: false,
    });
    setBusy(null);
    if (!r.ok) return setError(errorMessage(r.error));
    if (onSignedIn) onSignedIn();
    else window.location.assign(next);
  }

  async function sendLink() {
    if (!email) return setError('Informe seu e-mail para receber o link.');
    setBusy('link');
    setError(null);
    const r = await api('/auth/magic-link', {
      method: 'POST',
      body: { email },
      redirectOn401: false,
    });
    setBusy(null);
    if (!r.ok) return setError(errorMessage(r.error));
    setLinkSent(true);
    onLinkSent?.();
  }

  if (linkSent) {
    return (
      <Alert tone="sucesso">
        Se houver uma conta para <strong>{email}</strong>, o link de acesso chegará em instantes.
        Abra-o neste navegador.
      </Alert>
    );
  }

  return (
    <form onSubmit={signIn} className="space-y-5" noValidate>
      {error ? <Alert tone="erro">{error}</Alert> : null}
      <Field label="E-mail">
        <Input
          type="email"
          name="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      <Field label="Senha">
        <Input
          type="password"
          name="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      <div className="flex flex-col gap-3 sm:flex-row">
        <Button type="submit" busy={busy === 'senha'} className="sm:flex-1">
          {busy === 'senha' ? 'Entrando…' : 'Entrar'}
        </Button>
        <Button
          type="button"
          variant="secundario"
          busy={busy === 'link'}
          onClick={sendLink}
          className="sm:flex-1"
        >
          {busy === 'link' ? 'Enviando…' : 'Receber link por e-mail'}
        </Button>
      </div>
    </form>
  );
}
