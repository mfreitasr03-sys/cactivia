'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';

export interface PlanCandidateView {
  contactId: string;
  fullName: string | null;
  priorityScore: number | null;
  diagnosis: {
    summary: string;
    followups: {
      action: string;
      reason: string;
      evidence: { factId: string; statement: string; refs: { type: string; id: string }[] }[];
    }[];
    insufficiency: {
      level: string;
      score: number;
      unknowns: { field: string; impact: string }[];
      declared: string | null;
    };
  };
  messages: { step: number; body: string; factIds: string[] }[];
}

export interface DiagnosisPlanView {
  id: string;
  status: string;
  payload: {
    candidates: PlanCandidateView[];
    excludedForReview: number;
    sendingEnabled: false;
    selectionApproved?: string[];
  };
  sendingEnabled: false;
}

const STATUS_LABELS: Record<string, string> = {
  pending_approval: 'Aguardando aprovação humana',
  approved: 'Aprovado — envio continua desligado',
  rejected: 'Rejeitado',
};

export function PrepareDiagnosisButton({ orgId, listId }: { orgId: string; listId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function prepare() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/organizations/${orgId}/recovery-lists/${listId}/diagnosis-plan`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      );
      if (!res.ok) throw new Error('prepare');
      router.refresh();
    } catch {
      setError('Não foi possível preparar o diagnóstico. Confira se a lista foi calculada.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid gap-2">
      {error ? <Alert tone="erro">{error}</Alert> : null}
      <Button onClick={prepare} disabled={busy}>
        {busy ? 'Preparando…' : 'Bot: selecionar melhores e preparar cadência'}
      </Button>
    </div>
  );
}

export function DiagnosisPlanCard({ orgId, plan }: { orgId: string; plan: DiagnosisPlanView }) {
  const router = useRouter();
  const [selected, setSelected] = useState<string[]>(
    plan.payload.selectionApproved ?? plan.payload.candidates.map((c) => c.contactId),
  );
  const [messagesApproved, setMessagesApproved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = plan.status === 'pending_approval';

  async function decide(kind: 'approve' | 'reject') {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/organizations/${orgId}/diagnosis-plans/${plan.id}/${kind}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(kind === 'approve' ? { contactIds: selected, messagesApproved } : {}),
      });
      if (!res.ok) throw new Error(kind);
      router.refresh();
    } catch {
      setError(
        kind === 'approve'
          ? 'Aprovação recusada: selecione ao menos um contato e confirme as mensagens.'
          : 'Não foi possível rejeitar o plano.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="grid gap-4 rounded-[var(--radius-painel)] border border-linha bg-superficie p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold">{STATUS_LABELS[plan.status] ?? plan.status}</h2>
        <span className="rounded-full bg-ambar-claro px-3 py-1 text-xs font-semibold text-tinta">
          Envio desligado
        </span>
      </div>
      <p className="text-sm text-tinta-suave">
        {plan.payload.candidates.length} contato(s) selecionado(s) pelo bot entre os elegíveis
        {plan.payload.excludedForReview > 0
          ? `; ${plan.payload.excludedForReview} fora da seleção automática por revisão humana`
          : ''}
        . Nada dispara sem aprovação humana da seleção e das mensagens — e, nesta etapa, nem com
        aprovação: o envio segue desligado.
      </p>
      {plan.payload.candidates.length === 0 ? (
        <p className="text-sm">Nenhum candidato elegível para preparar agora.</p>
      ) : (
        <ul className="grid gap-4">
          {plan.payload.candidates.map((c) => (
            <li
              key={c.contactId}
              className="grid gap-3 rounded-[var(--radius-campo)] border border-linha p-4"
            >
              <label className="flex min-h-12 items-center gap-3 font-bold">
                <input
                  type="checkbox"
                  className="h-5 w-5"
                  disabled={!pending}
                  checked={selected.includes(c.contactId)}
                  onChange={(e) =>
                    setSelected((prev) =>
                      e.target.checked
                        ? [...prev, c.contactId]
                        : prev.filter((id) => id !== c.contactId),
                    )
                  }
                />
                {c.fullName ?? 'Sem nome'}
                {c.priorityScore !== null ? (
                  <span className="text-sm font-semibold text-tinta-suave">
                    {c.priorityScore} pontos
                  </span>
                ) : null}
              </label>
              <p className="text-sm">{c.diagnosis.summary}</p>
              {c.diagnosis.insufficiency.declared ? (
                <Alert tone="info">{c.diagnosis.insufficiency.declared}</Alert>
              ) : null}
              {c.diagnosis.followups.length > 0 ? (
                <div className="grid gap-2">
                  <h3 className="text-sm font-bold">Follow-ups ancorados em evidência</h3>
                  <ul className="grid gap-2 text-sm">
                    {c.diagnosis.followups.map((f, i) => (
                      <li key={i}>
                        <strong>{f.action}</strong> — {f.reason}
                        <ul className="mt-1 grid gap-1 text-tinta-suave">
                          {f.evidence.map((e) => (
                            <li key={e.factId}>
                              Evidência: {e.statement} (
                              {e.refs.map((r) => `${r.type}:${r.id.slice(0, 8)}`).join(', ')})
                            </li>
                          ))}
                        </ul>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <div className="grid gap-2">
                <h3 className="text-sm font-bold">Cadência preparada (3 mensagens)</h3>
                <ol className="grid gap-2">
                  {c.messages.map((m) => (
                    <li key={m.step} className="rounded-[var(--radius-campo)] bg-papel p-3 text-sm">
                      <span className="font-semibold">Mensagem {m.step}: </span>
                      {m.body}
                      {m.factIds.length > 0 ? (
                        <span className="mt-1 block text-xs text-tinta-suave">
                          Nasceu do contexto: {m.factIds.join(', ')}
                        </span>
                      ) : (
                        <span className="mt-1 block text-xs text-tinta-suave">
                          Mensagem neutra — sem fato utilizável para citar.
                        </span>
                      )}
                    </li>
                  ))}
                </ol>
              </div>
            </li>
          ))}
        </ul>
      )}
      {pending ? (
        <div className="grid gap-3">
          <label className="flex min-h-12 items-center gap-3 text-sm font-semibold">
            <input
              type="checkbox"
              className="h-5 w-5"
              checked={messagesApproved}
              onChange={(e) => setMessagesApproved(e.target.checked)}
            />
            Aprovo as mensagens da cadência como estão
          </label>
          {error ? <Alert tone="erro">{error}</Alert> : null}
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => decide('approve')}
              disabled={busy || selected.length === 0 || !messagesApproved}
            >
              Aprovar seleção e mensagens
            </Button>
            <Button onClick={() => decide('reject')} disabled={busy}>
              Rejeitar plano
            </Button>
            <Button disabled title="Envio desligado nesta etapa">
              Disparar (desligado)
            </Button>
          </div>
        </div>
      ) : (
        <Button disabled title="Envio desligado nesta etapa">
          Disparar (desligado)
        </Button>
      )}
    </section>
  );
}
