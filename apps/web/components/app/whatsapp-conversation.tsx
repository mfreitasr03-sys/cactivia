'use client';

import { useState } from 'react';
import type { WhatsAppApproachView, WhatsAppConversationView } from '@retorna/core/messaging';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';
import {
  WHATSAPP_BLOCK_LABELS,
  WHATSAPP_CADENCE_DRAFTS,
  WHATSAPP_MESSAGE_STATUS_LABELS,
  WHATSAPP_SIGNAL_LABELS,
  WHATSAPP_STATUS_LABELS,
} from '../../lib/whatsapp-ui';

const ERROR_LABELS: Record<string, string> = {
  invalid_input: 'Confira a mensagem e tente de novo.',
  forbidden: 'Seu papel não pode abordar leads pelo WhatsApp.',
  candidate_not_found: 'Candidato não encontrado.',
  approach_not_found: 'Abordagem não encontrada.',
  no_whatsapp_channel: 'Este contato não tem canal de WhatsApp.',
  handoff_not_allowed: 'Entrega ao vendedor só com interesse demonstrado pelo lead.',
};

/**
 * Conversa de abordagem WhatsApp do candidato: cadência de até 3 mensagens
 * com estado por mensagem, sinais de interesse da resposta, portão de
 * qualificação e entrega ao vendedor só com interesse. Com o envio
 * desligado, a tela mostra o portão e a tentativa fica registrada como
 * bloqueada — nenhuma mensagem sai.
 */
export function WhatsAppConversation({
  orgId,
  listId,
  contactId,
  initial,
}: {
  orgId: string;
  listId: string;
  contactId: string;
  initial: WhatsAppConversationView;
}) {
  const [approach, setApproach] = useState<WhatsAppApproachView | null>(initial.approach);
  const [draft, setDraft] = useState(
    WHATSAPP_CADENCE_DRAFTS[Math.min(initial.approach?.cadenceStep ?? 0, 2)] ?? '',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const base = `/api/organizations/${orgId}/recovery-lists/${listId}/candidates/${contactId}/whatsapp`;
  const step = approach?.cadenceStep ?? 0;
  const terminal =
    approach !== null &&
    ['handoff_ready', 'handed_off', 'not_interested', 'opted_out', 'cadence_exhausted'].includes(
      approach.status,
    );

  async function call(path: string, body?: Record<string, unknown>) {
    const response = await fetch(path, {
      method: 'POST',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(ERROR_LABELS[String(data.error ?? '')] ?? 'Não foi possível concluir.');
    }
    return data;
  }

  async function start() {
    setBusy(true);
    setError(null);
    try {
      const data = await call(base);
      setApproach(data.approach as WhatsAppApproachView);
      setNotice('Abordagem iniciada. Nada foi enviado ainda.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não foi possível iniciar.');
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const data = await call(`${base}/send`, {
        body: draft,
        idempotencyKey: crypto.randomUUID(),
      });
      const result = data.result as {
        outcome: string;
        approach: WhatsAppApproachView;
        block?: string;
        failureReason?: string;
      };
      setApproach(result.approach);
      if (result.outcome === 'sent') {
        setNotice('Mensagem aceita pelo provedor. Entrega e leitura chegam por webhook.');
        setDraft(WHATSAPP_CADENCE_DRAFTS[Math.min(result.approach.cadenceStep, 2)] ?? '');
      } else if (result.outcome === 'blocked') {
        setNotice(
          WHATSAPP_BLOCK_LABELS[result.block ?? ''] ??
            'Tentativa bloqueada no portão — nenhuma mensagem saiu.',
        );
      } else if (result.outcome === 'failed') {
        setError('O provedor não aceitou o envio. A tentativa ficou registrada; tente de novo.');
      } else {
        setNotice('Esta tentativa já estava registrada — nada foi enviado duas vezes.');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não foi possível enviar.');
    } finally {
      setBusy(false);
    }
  }

  async function handoff() {
    setBusy(true);
    setError(null);
    try {
      const data = await call(`${base}/handoff`);
      setApproach(data.approach as WhatsAppApproachView);
      setNotice('Entregue ao vendedor. Proposta e fechamento são dele.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não foi possível entregar.');
    } finally {
      setBusy(false);
    }
  }

  if (!initial.hasWhatsAppChannel) {
    return (
      <Alert tone="aviso">
        Este contato não tem canal de WhatsApp na base — abordagem por WhatsApp não é possível.
      </Alert>
    );
  }

  return (
    <div className="grid gap-4">
      {!initial.sendingEnabled ? (
        <Alert tone="aviso">
          Envio de WhatsApp <strong>desligado</strong> neste ambiente. A conversa, a cadência e o
          portão funcionam e registram cada tentativa como bloqueada — nenhuma mensagem sai até a
          conta do provedor e a base legal estarem prontas.
        </Alert>
      ) : !initial.providerConfigured ? (
        <Alert tone="aviso">
          Envio ligado, mas o provedor não está configurado — nenhuma mensagem sai.
        </Alert>
      ) : null}

      {approach ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="rounded-full border border-linha bg-papel px-3 py-1 font-semibold">
              {WHATSAPP_STATUS_LABELS[approach.status] ?? approach.status}
            </span>
            <span aria-label={`Cadência: ${step} de ${approach.cadenceMaxSteps} mensagens`}>
              {[1, 2, 3].map((n) => (
                <span
                  key={n}
                  aria-hidden="true"
                  className={`mr-1 inline-block h-2.5 w-2.5 rounded-full ${
                    n <= step ? 'bg-petroleo' : 'bg-linha'
                  }`}
                />
              ))}
              <span className="text-tinta-suave">
                {step}/{approach.cadenceMaxSteps} mensagens
              </span>
            </span>
          </div>

          {approach.messages.length === 0 ? (
            <p className="text-sm text-tinta-suave">
              Nenhuma mensagem ainda. Revise o rascunho abaixo antes de qualquer envio.
            </p>
          ) : (
            <ul className="grid gap-2" aria-label="Conversa">
              {approach.messages.map((message) => (
                <li
                  key={message.id}
                  className={`max-w-[88%] rounded-[var(--radius-campo)] border px-4 py-3 text-sm ${
                    message.direction === 'outbound'
                      ? 'justify-self-end border-petroleo/30 bg-petroleo-claro'
                      : 'justify-self-start border-linha bg-papel'
                  }`}
                >
                  <p className="whitespace-pre-wrap">{message.body}</p>
                  <p className="mt-1 text-xs text-tinta-suave">
                    {message.direction === 'outbound'
                      ? `Mensagem ${message.cadenceStep ?? ''} da cadência · `
                      : 'Resposta do lead · '}
                    {WHATSAPP_MESSAGE_STATUS_LABELS[message.status] ?? message.status}
                    {message.interestSignal
                      ? ` · ${WHATSAPP_SIGNAL_LABELS[message.interestSignal] ?? message.interestSignal}`
                      : ''}
                    {message.failureReason ? ` · ${message.failureReason}` : ''}
                  </p>
                </li>
              ))}
            </ul>
          )}

          {approach.status === 'handoff_ready' ? (
            <div className="grid gap-2">
              <Alert tone="sucesso">
                Interesse demonstrado. O portão de qualificação liberou a entrega — proposta e
                fechamento são do vendedor.
              </Alert>
              <Button busy={busy} onClick={handoff}>
                Entregar ao vendedor
              </Button>
            </div>
          ) : approach.status === 'handed_off' ? (
            <Alert tone="sucesso">Lead entregue ao vendedor.</Alert>
          ) : null}

          {!terminal ? (
            <div className="grid gap-2">
              <label className="text-sm font-semibold" htmlFor="whatsapp-draft">
                Próxima mensagem da cadência ({step + 1} de {approach.cadenceMaxSteps})
              </label>
              <textarea
                id="whatsapp-draft"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={4}
                maxLength={4096}
                className="w-full rounded-[var(--radius-campo)] border border-linha bg-papel px-4 py-3 text-base"
              />
              <p className="text-xs text-tinta-suave">
                Antes de sair, a permissão é revalidada (supressão, opt-out e evidência vigente).
                Qualquer resposta do lead pausa a cadência.
              </p>
              <Button busy={busy} disabled={draft.trim().length === 0} onClick={send}>
                {initial.sendingEnabled
                  ? 'Enviar pelo WhatsApp'
                  : 'Registrar tentativa (envio desligado)'}
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <div className="grid gap-2">
          <p className="text-sm text-tinta-suave">
            Abordagem em cadência de até 3 mensagens, com qualificação pela resposta e entrega ao
            vendedor só com interesse demonstrado.
          </p>
          <Button busy={busy} onClick={start}>
            Iniciar abordagem no WhatsApp
          </Button>
        </div>
      )}

      {notice ? <Alert tone="info">{notice}</Alert> : null}
      {error ? <Alert tone="erro">{error}</Alert> : null}
    </div>
  );
}
