'use client';

import { useState, type FormEvent } from 'react';
import { api } from '../../lib/ui/api';
import { errorMessage } from '../../lib/ui/messages';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';
import { Field, Input, Select } from '../ui/field';

const TIMEZONES = [
  ['America/Sao_Paulo', 'Brasília (São Paulo, Rio, Sul, Nordeste)'],
  ['America/Manaus', 'Amazonas (Manaus)'],
  ['America/Cuiaba', 'Mato Grosso (Cuiabá)'],
  ['America/Rio_Branco', 'Acre (Rio Branco)'],
  ['America/Noronha', 'Fernando de Noronha'],
] as const;

export function CreateOrganizationForm() {
  const [name, setName] = useState('');
  const [timezone, setTimezone] = useState<string>('America/Sao_Paulo');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const r = await api<{ organizationId: string }>('/api/organizations', {
      method: 'POST',
      body: { name, timezone },
    });
    if (!r.ok) {
      setBusy(false);
      return setError(errorMessage(r.error));
    }
    window.location.assign(`/o/${r.data.organizationId}`);
  }

  return (
    <form onSubmit={submit} className="space-y-5">
      {error ? <Alert tone="erro">{error}</Alert> : null}
      <Field label="Nome da empresa">
        <Input
          required
          maxLength={200}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Ex.: Distribuidora Paraty"
        />
      </Field>
      <Field label="Fuso horário" hint="Define os horários de contato das campanhas.">
        <Select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
          {TIMEZONES.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </Select>
      </Field>
      <Button type="submit" busy={busy}>
        {busy ? 'Criando…' : 'Criar organização'}
      </Button>
    </form>
  );
}
