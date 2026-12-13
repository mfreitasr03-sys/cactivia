'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';

const CHANNEL_OPTIONS = [
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'email', label: 'E-mail' },
  { value: 'phone', label: 'Telefone' },
] as const;

const ERROR_LABELS: Record<string, string> = {
  invalid_input: 'Confira o nome, o universo e os canais da lista.',
  forbidden: 'Seu papel não pode criar ou recalcular listas.',
  list_not_found: 'Lista não encontrada.',
  universe_too_large:
    'A base é grande demais para montar a lista de uma vez. Fale com o suporte para a montagem em fila.',
};

/**
 * Criar lista de reativação (Etapa 2.9): passos curtos numa tela só — nome,
 * universo e canais — e a montagem conclui a criação. Finalidade é fixa
 * (reativação comercial, D-8) e nada é enviado a partir da lista.
 */
export function CreateRecoveryListForm({ orgId }: { orgId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [universe, setUniverse] = useState<'lead' | 'customer'>('lead');
  const [channels, setChannels] = useState<string[]>(['whatsapp', 'email']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Lista já criada (montagem falhou ou abertura demorou): o formulário
  // destrava com saída — tentar montar de novo na MESMA lista ou abri-la
  // pelo link — sem criar outra lista nem ficar morto esperando navegação.
  const [createdListId, setCreatedListId] = useState<string | null>(null);
  const navigationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (navigationTimer.current) clearTimeout(navigationTimer.current);
    },
    [],
  );

  function toggleChannel(value: string) {
    setChannels((prev) =>
      prev.includes(value) ? prev.filter((c) => c !== value) : [...prev, value],
    );
  }

  function openCreatedList(listId: string) {
    // Anti-flash no caminho feliz: `busy` continua ligado enquanto a
    // navegação não conclui, então o formulário não pisca de volta.
    // Se a abertura travar (rede do celular), destrava com link direto.
    router.push(`/o/${orgId}/reativacao/${listId}`);
    if (navigationTimer.current) clearTimeout(navigationTimer.current);
    navigationTimer.current = setTimeout(() => {
      setCreatedListId(listId);
      setError(
        'A lista foi criada, mas a abertura demorou mais que o esperado. Abra a lista pelo link abaixo.',
      );
      setBusy(false);
    }, 8000);
  }

  async function calculate(listId: string): Promise<boolean> {
    const calculated = await fetch(
      `/api/organizations/${orgId}/recovery-lists/${listId}/calculate`,
      { method: 'POST' },
    );
    if (!calculated.ok) {
      const body = (await calculated.json().catch(() => ({}))) as { error?: string };
      setCreatedListId(listId);
      setError(
        ERROR_LABELS[body.error ?? ''] ??
          'A lista foi criada, mas a montagem falhou. Tente montar de novo ou abra a lista.',
      );
      setBusy(false);
      return false;
    }
    return true;
  }

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      // Retry após montagem falhar: remonta a lista já criada, sem duplicar.
      if (createdListId) {
        if (await calculate(createdListId)) openCreatedList(createdListId);
        return;
      }
      const created = await fetch(`/api/organizations/${orgId}/recovery-lists`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, universe, channels }),
      });
      const createdBody = (await created.json().catch(() => ({}))) as {
        list?: { id: string };
        error?: string;
      };
      if (!created.ok || !createdBody.list) {
        setError(ERROR_LABELS[createdBody.error ?? ''] ?? 'Não foi possível criar a lista.');
        setBusy(false);
        return;
      }
      const listId = createdBody.list.id;
      if (await calculate(listId)) openCreatedList(listId);
    } catch {
      setError('Falha de conexão. Tente de novo.');
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Button className="min-h-11" onClick={() => setOpen(true)}>
        Nova lista
      </Button>
    );
  }

  const chip = (active: boolean) =>
    `inline-flex min-h-11 items-center rounded-full px-4 text-sm font-semibold ${
      active
        ? 'bg-petroleo text-sobre-acento'
        : 'border border-linha bg-superficie text-tinta-suave hover:text-tinta'
    }`;

  return (
    <section
      aria-label="Nova lista de reativação"
      className="grid gap-5 rounded-[var(--radius-painel)] border border-linha bg-superficie p-5"
    >
      <div>
        <h2 className="text-lg font-bold">Nova lista</h2>
        <p className="mt-1 text-sm text-tinta-suave">
          A lista nasce em rascunho: ninguém é abordado a partir dela. Ela mostra quem pode ser
          abordado, em que ordem e por quê — e quem não pode, com o motivo.
        </p>
      </div>
      {error ? <Alert tone="erro">{error}</Alert> : null}
      <label className="grid gap-1.5 text-sm font-semibold">
        Nome da lista
        <input
          value={name}
          disabled={createdListId !== null}
          onChange={(e) => setName(e.target.value)}
          placeholder="Ex.: Leads parados de novembro"
          maxLength={120}
          className="min-h-11 rounded-[var(--radius-campo)] border border-linha bg-papel px-3 text-base font-normal"
        />
      </label>
      <fieldset className="grid gap-2">
        <legend className="text-sm font-semibold">Quem entra</legend>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            aria-pressed={universe === 'lead'}
            className={chip(universe === 'lead')}
            disabled={createdListId !== null}
            onClick={() => setUniverse('lead')}
          >
            Leads
          </button>
          <button
            type="button"
            aria-pressed={universe === 'customer'}
            className={chip(universe === 'customer')}
            disabled={createdListId !== null}
            onClick={() => setUniverse('customer')}
          >
            Clientes
          </button>
        </div>
      </fieldset>
      <fieldset className="grid gap-2">
        <legend className="text-sm font-semibold">Canais avaliados</legend>
        <div className="flex flex-wrap gap-2">
          {CHANNEL_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={channels.includes(option.value)}
              className={chip(channels.includes(option.value))}
              disabled={createdListId !== null}
              onClick={() => toggleChannel(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className="text-sm text-tinta-suave">
          A permissão é conferida canal a canal, para reativação comercial. Quem não tiver permissão
          comprovada aparece na lista como não abordável, com o motivo.
        </p>
      </fieldset>
      {createdListId ? (
        <p className="text-sm">
          <Link
            href={`/o/${orgId}/reativacao/${createdListId}`}
            className="font-semibold text-petroleo underline"
          >
            Abrir a lista criada
          </Link>
        </p>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button
          className="min-h-11"
          busy={busy}
          disabled={name.trim().length === 0 || channels.length === 0}
          onClick={submit}
        >
          {busy
            ? 'Montando a lista…'
            : createdListId
              ? 'Tentar montar de novo'
              : 'Criar e montar a lista'}
        </Button>
        <Button
          variant="secundario"
          className="min-h-11"
          disabled={busy}
          onClick={() => setOpen(false)}
        >
          Cancelar
        </Button>
      </div>
    </section>
  );
}

/** Recalcular: ação principal do detalhe; a foto nova substitui a anterior. */
export function RecalculateButton({ orgId, listId }: { orgId: string; listId: string }) {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function recalculate() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/organizations/${orgId}/recovery-lists/${listId}/calculate`, {
        method: 'POST',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(ERROR_LABELS[body.error ?? ''] ?? 'Não foi possível recalcular. Tente de novo.');
        return;
      }
      // A transição segura o estado ocupado até a tela nova (horário e
      // resultados recalculados) substituir a atual — sem recarregar.
      startTransition(() => {
        router.refresh();
      });
    } catch {
      setError('Falha de conexão. Tente de novo.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-2">
      <Button className="min-h-11" busy={busy || refreshing} onClick={recalculate}>
        {busy || refreshing ? 'Recalculando…' : 'Recalcular'}
      </Button>
      {error ? <Alert tone="erro">{error}</Alert> : null}
    </div>
  );
}
