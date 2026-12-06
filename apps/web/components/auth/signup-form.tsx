'use client';

import { useState, type FormEvent } from 'react';
import { api } from '../../lib/ui/api';
import { errorMessage } from '../../lib/ui/messages';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';
import { Field, Input } from '../ui/field';

/** Cadastro com senha. Depois de enviar, mostra o estado "verifique seu e-mail". */
export function SignupForm({
  onSent,
  initialSentTo,
}: {
  onSent?: () => void;
  initialSentTo?: string;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(initialSentTo ?? null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (password.length < 12) return setError('A senha precisa ter pelo menos 12 caracteres.');
    setBusy(true);
    setError(null);
    const r = await api('/auth/signup', {
      method: 'POST',
      body: { email, password },
      redirectOn401: false,
    });
    setBusy(false);
    if (!r.ok) return setError(errorMessage(r.error));
    setSentTo(email);
    onSent?.();
  }

  if (sentTo) {
    return (
      <div className="space-y-4">
        <Alert tone="sucesso">
          Enviamos um link de confirmação para <strong>{sentTo}</strong>.
        </Alert>
        <p className="text-tinta-suave">
          Abra o e-mail e clique em <em>Confirmar e-mail</em>. Depois disso você já entra no
          RETORNA. Não chegou? Confira o spam ou cadastre-se de novo em alguns minutos.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-5" noValidate>
      {error ? <Alert tone="erro">{error}</Alert> : null}
      <Field label="E-mail de trabalho">
        <Input
          type="email"
          name="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      <Field label="Senha" hint="Pelo menos 12 caracteres.">
        <Input
          type="password"
          name="password"
          autoComplete="new-password"
          minLength={12}
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      <Button type="submit" busy={busy} className="w-full">
        {busy ? 'Criando conta…' : 'Criar conta'}
      </Button>
    </form>
  );
}
