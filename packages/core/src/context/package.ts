import { CONTEXT_CONFIG_V1, type ContextEngineConfig } from './config';
import { contextFingerprint, sortProjection } from './fingerprint';
import {
  contextPackageSchema,
  type ContextPackage,
  type ContextProjection,
  type DealProjection,
  type EventProjection,
  type EvidenceRef,
  type Fact,
  type Unknown,
} from './types';

/**
 * Construção pura do `ContextPackage` (D-6): sem I/O, sem relógio interno.
 * Mesma projeção + mesmo `asOf` + mesma configuração → pacote idêntico.
 *
 * Garantias por construção:
 * - todo fato nasce com ≥ 1 evidência tipada de registro da própria
 *   projeção (D-2); sem evidência, o fato simplesmente não é criado;
 * - falha fechada: ausência/conflito rebaixa suficiência e estratégia,
 *   nunca promove; sem histórico → `insufficient` + `neutral`, sem erro;
 * - sensível fora (D-5): a projeção já não contém texto livre nem evento
 *   sensível; a marca `hasSensitiveData` só limita estratégia, exige
 *   revisão humana e omite o fato/sinal de motivo de perda;
 * - `inferences: []` na v1 (D-3).
 */

const DAY_MS = 86_400_000;

/**
 * Dias por dia-calendário UTC (endurecimento 5): o limiar vira à meia-noite
 * UTC, a mesma fronteira do fingerprint (granularidade de dia). Pacote e
 * fingerprint têm a mesma granularidade — snapshot reusado dentro do dia
 * nunca está velho por limiar intradia. Trade-off: "7 dias" é diferença de
 * datas UTC, não 168h exatas (proposta de 05/12 10h já conta 7 em 12/12 00h).
 */
function daysBetween(fromIso: string, asOf: Date): number {
  return Math.floor(asOf.getTime() / DAY_MS) - Math.floor(new Date(fromIso).getTime() / DAY_MS);
}

/**
 * Recorte point-in-time da projeção (endurecimento 3): nada posterior ao
 * `asOf` entra no pacote. Semântica por fonte:
 * - eventos: `occurredAt <= asOf`;
 * - observações: `observedAt <= asOf`; sem `observedAt`, quem recorta é o
 *   serviço, por `coalesce(observed_at, recorded_at) <= asOf` (a projeção
 *   pura não carrega `recorded_at`);
 * - deals: abertos depois do `asOf` ficam fora (sem `openedAt`, a projeção
 *   do serviço já recortou por `created_at`); fechamento futuro não afirma
 *   desfecho — `closedAt`/`lossReasonCode` anulados e status won/lost vira
 *   desconhecido (null), nunca inventado;
 * - `lastInteractionAt` futuro é anulado.
 * Limitação declarada: campos de estado atual sem histórico (stage do deal,
 * owner, empresa) refletem o presente; o recorte é de existência/desfecho,
 * não reconstrução histórica completa.
 */
export function filterProjectionAsOf(p: ContextProjection, asOf: Date): ContextProjection {
  const asOfMs = asOf.getTime();
  const atOrBefore = (iso: string | null) => iso !== null && new Date(iso).getTime() <= asOfMs;
  return {
    contact: {
      ...p.contact,
      lastInteractionAt: atOrBefore(p.contact.lastInteractionAt)
        ? p.contact.lastInteractionAt
        : null,
    },
    company: p.company,
    deals: p.deals
      .filter((d) => d.openedAt === null || atOrBefore(d.openedAt))
      .map((d) =>
        d.closedAt !== null && !atOrBefore(d.closedAt)
          ? {
              ...d,
              closedAt: null,
              lossReasonCode: null,
              status: d.status === 'won' || d.status === 'lost' ? null : d.status,
            }
          : d,
      ),
    events: p.events.filter((e) => atOrBefore(e.occurredAt)),
    observations: p.observations.filter((o) => o.observedAt === null || atOrBefore(o.observedAt)),
  };
}

const DEAL_STATUS_LABELS: Record<string, string> = {
  open: 'aberta',
  won: 'ganha',
  lost: 'perdida',
};

function dateOnly(iso: string): string {
  return iso.slice(0, 10);
}

/** Deal "mais recente": maior data conhecida (fechamento/abertura), desempate por id. */
function latestDeal(deals: DealProjection[]): DealProjection | null {
  let best: DealProjection | null = null;
  let bestKey = '';
  for (const d of deals) {
    const key = `${d.closedAt ?? d.openedAt ?? ''}|${d.id}`;
    if (key > bestKey) {
      bestKey = key;
      best = d;
    }
  }
  return best;
}

function observationEvidence(
  p: ContextProjection,
  entityType: 'contact' | 'company' | 'deal',
  entityId: string,
  field: string,
): EvidenceRef[] {
  const obs = p.observations.find(
    (o) => o.entityType === entityType && o.entityId === entityId && o.field === field && o.applied,
  );
  return obs ? [{ type: 'field_observation', id: obs.id }] : [];
}

export function buildContextPackage(
  rawProjection: ContextProjection,
  asOf: Date,
  config: ContextEngineConfig = CONTEXT_CONFIG_V1,
): ContextPackage {
  const p = sortProjection(filterProjectionAsOf(rawProjection, asOf));
  const { contact } = p;
  const events = p.events;
  const lastEvent: EventProjection | null = events.length ? events[events.length - 1]! : null;
  const deal = latestDeal(p.deals);
  const hasHistory = events.length > 0 || p.deals.length > 0 || contact.lastInteractionAt !== null;

  // --- Conflitos entre fontes (perdem consistência, nunca viram inferência)
  const conflicts: string[] = [];
  const openDeals = p.deals.filter((d) => d.status === 'open');
  if (new Set(openDeals.map((d) => d.stage ?? '')).size > 1) {
    conflicts.push('open_deals_divergent_stage');
  }
  if (contact.lastInteractionAt && lastEvent) {
    const diffDays = Math.abs(
      (new Date(contact.lastInteractionAt).getTime() - new Date(lastEvent.occurredAt).getTime()) /
        DAY_MS,
    );
    if (diffDays > 1) conflicts.push('last_interaction_diverges_from_timeline');
  }
  if (
    p.deals.some((d) => d.status === 'won') &&
    openDeals.length > 0 &&
    contact.universe === 'lead'
  ) {
    conflicts.push('lead_with_won_and_open_deals');
  }

  // --- Fatos (catálogo fechado v1; evidência obrigatória)
  const facts: Fact[] = [];
  const addFact = (fact: Omit<Fact, 'origin'>) => {
    if (fact.evidence.length >= 1) facts.push({ ...fact, origin: 'structured' });
  };

  const lastInteractionAt = lastEvent?.occurredAt ?? contact.lastInteractionAt;
  if (lastInteractionAt) {
    addFact({
      id: 'fact:last_interaction',
      kind: 'last_interaction',
      statement: `Última interação registrada em ${dateOnly(lastInteractionAt)}`,
      value: { occurredAt: lastInteractionAt, type: lastEvent?.type ?? null },
      evidence: lastEvent
        ? [{ type: 'timeline_event', id: lastEvent.id }]
        : [
            ...observationEvidence(p, 'contact', contact.id, 'last_interaction_at'),
            { type: 'contact', id: contact.id },
          ],
    });
  }

  const productDeal = [...p.deals]
    .filter((d) => d.productNames.length > 0)
    .sort((a, b) =>
      `${b.closedAt ?? b.openedAt ?? ''}|${b.id}` > `${a.closedAt ?? a.openedAt ?? ''}|${a.id}`
        ? 1
        : -1,
    )[0];
  if (productDeal) {
    addFact({
      id: 'fact:product_interest',
      kind: 'product_interest',
      statement: `Produto de interesse registrado: ${productDeal.productNames.join(', ')}`,
      value: { productNames: productDeal.productNames },
      evidence: [
        { type: 'deal', id: productDeal.id },
        ...observationEvidence(p, 'deal', productDeal.id, 'product_names'),
      ],
    });
  }

  const proposalEvent = [...events].reverse().find((e) => e.type === 'proposal');
  const proposalDeal =
    deal && (deal.stage === 'proposal' || deal.stage === 'proposta') ? deal : null;
  if (proposalEvent || proposalDeal) {
    const when = proposalEvent?.occurredAt ?? proposalDeal?.openedAt ?? null;
    addFact({
      id: 'fact:proposal_sent',
      kind: 'proposal_sent',
      statement: when
        ? `Proposta registrada em ${dateOnly(when)}`
        : 'Proposta registrada na oportunidade',
      value: { occurredAt: when },
      evidence: proposalEvent
        ? [{ type: 'timeline_event', id: proposalEvent.id }]
        : [{ type: 'deal', id: proposalDeal!.id }],
    });
  }

  // D-5: com marca sensível, motivo de perda é omitido mesmo havendo código.
  const lostDeal = [...p.deals]
    .filter((d) => d.status === 'lost' && d.lossReasonCode)
    .sort((a, b) => (`${b.closedAt ?? ''}|${b.id}` > `${a.closedAt ?? ''}|${a.id}` ? 1 : -1))[0];
  if (lostDeal && !contact.hasSensitiveData) {
    addFact({
      id: 'fact:loss_reason',
      kind: 'loss_reason',
      statement: `Motivo de perda registrado: ${lostDeal.lossReasonCode}`,
      value: { lossReasonCode: lostDeal.lossReasonCode },
      evidence: [{ type: 'deal', id: lostDeal.id }],
    });
  }

  const purchaseEvent = [...events].reverse().find((e) => e.type === 'purchase');
  const wonDeal = [...p.deals]
    .filter((d) => d.status === 'won')
    .sort((a, b) => (`${b.closedAt ?? ''}|${b.id}` > `${a.closedAt ?? ''}|${a.id}` ? 1 : -1))[0];
  if (purchaseEvent || wonDeal) {
    const when = purchaseEvent?.occurredAt ?? wonDeal?.closedAt ?? null;
    addFact({
      id: 'fact:purchase',
      kind: 'purchase',
      statement: when ? `Compra registrada em ${dateOnly(when)}` : 'Compra registrada',
      value: { occurredAt: when },
      evidence: purchaseEvent
        ? [{ type: 'timeline_event', id: purchaseEvent.id }]
        : [{ type: 'deal', id: wonDeal!.id }],
    });
  }

  const meetingEvent = [...events].reverse().find((e) => e.type === 'meeting');
  if (meetingEvent) {
    addFact({
      id: 'fact:meeting',
      kind: 'meeting',
      statement: `Reunião registrada em ${dateOnly(meetingEvent.occurredAt)}`,
      value: { occurredAt: meetingEvent.occurredAt },
      evidence: [{ type: 'timeline_event', id: meetingEvent.id }],
    });
  }

  if (contact.ownerName) {
    addFact({
      id: 'fact:owner',
      kind: 'owner',
      statement: `Responsável comercial: ${contact.ownerName}`,
      value: { ownerName: contact.ownerName },
      evidence: [
        ...observationEvidence(p, 'contact', contact.id, 'owner_name'),
        { type: 'contact', id: contact.id },
      ],
    });
  }

  if (p.company) {
    addFact({
      id: 'fact:company',
      kind: 'company',
      statement: p.company.segment
        ? `Empresa: ${p.company.name} (${p.company.segment})`
        : `Empresa: ${p.company.name}`,
      value: { name: p.company.name, segment: p.company.segment },
      evidence: [{ type: 'company', id: p.company.id }],
    });
  }

  if (deal && (deal.stage || deal.status)) {
    addFact({
      id: 'fact:stage',
      kind: 'stage',
      statement: `Oportunidade mais recente: ${[
        deal.status ? `situação ${DEAL_STATUS_LABELS[deal.status] ?? deal.status}` : null,
        deal.stage ? `etapa ${deal.stage}` : null,
      ]
        .filter(Boolean)
        .join(', ')}`,
      value: { status: deal.status, stage: deal.stage },
      evidence: [{ type: 'deal', id: deal.id }],
    });
  }

  const factKinds = new Set(facts.map((f) => f.kind));
  const hasContentFact = (
    ['product_interest', 'proposal_sent', 'loss_reason', 'purchase'] as const
  ).some((k) => factKinds.has(k));

  // --- Estágio e interrupção (só campos estruturados; unknown é legítimo)
  const { stage, interruption } = deriveStage(p, asOf, config);

  // --- Desconhecidos (checklist determinístico)
  const unknowns: Unknown[] = [];
  if (!factKinds.has('product_interest'))
    unknowns.push({ field: 'product_interest', impact: 'high' });
  if (p.deals.some((d) => d.status === 'lost') && !factKinds.has('loss_reason')) {
    unknowns.push({ field: 'loss_reason', impact: 'high' });
  }
  if (!factKinds.has('proposal_sent') && !factKinds.has('purchase')) {
    unknowns.push({ field: 'proposal_or_purchase', impact: 'medium' });
  }
  if (!lastEvent || !(lastEvent.hasSummary || lastEvent.hasBody)) {
    unknowns.push({ field: 'last_interaction_content', impact: 'medium' });
  }
  if (!factKinds.has('owner')) unknowns.push({ field: 'owner', impact: 'low' });
  if (!factKinds.has('company')) unknowns.push({ field: 'company', impact: 'low' });
  if (!deal || (!deal.stage && !deal.status))
    unknowns.push({ field: 'deal_stage', impact: 'medium' });

  // --- Rubrica (D-4) e estratégia
  const r = config.rubric;
  const breakdown: Record<string, number> = {
    interaction_dated: lastInteractionAt ? r.interactionDated : 0,
    last_interaction_content:
      lastEvent && (lastEvent.hasSummary || lastEvent.hasBody) ? r.lastInteractionContent : 0,
    opportunity_stage: deal && (deal.stage || deal.status) ? r.opportunityStage : 0,
    product_interest: factKinds.has('product_interest') ? r.productInterest : 0,
    loss_or_outcome:
      factKinds.has('loss_reason') || factKinds.has('purchase') ? r.lossOrOutcome : 0,
    proposal_or_purchase:
      factKinds.has('proposal_sent') || factKinds.has('purchase') ? r.proposalOrPurchase : 0,
    owner: factKinds.has('owner') ? r.owner : 0,
    consistency: hasHistory && conflicts.length === 0 ? r.consistency : 0,
  };
  const score = Object.values(breakdown).reduce((a, b) => a + b, 0);
  const level: ContextPackage['sufficiency']['level'] =
    score >= config.thresholds.sufficient && hasContentFact
      ? 'sufficient'
      : score >= config.thresholds.partial
        ? 'partial'
        : 'insufficient';

  let strategy: ContextPackage['strategy'] =
    level === 'sufficient' ? 'contextual' : level === 'partial' ? 'partial_contextual' : 'neutral';
  let strategyReason =
    level === 'sufficient'
      ? 'sufficiency_sufficient'
      : level === 'partial'
        ? 'sufficiency_partial'
        : hasHistory
          ? 'sufficiency_insufficient'
          : 'no_history';
  // Teto D13: marca sensível limita a estratégia e exige revisão humana.
  if (contact.hasSensitiveData && strategy === 'contextual') {
    strategy = 'partial_contextual';
    strategyReason = 'capped_by_sensitive_data';
  }

  const timeline = events.slice(-config.timelineLimit).map((e) => ({
    id: e.id,
    type: e.type,
    direction: e.direction,
    occurredAt: e.occurredAt,
    dealId: e.dealId,
  }));

  return contextPackageSchema.parse({
    engineVersion: config.engineVersion,
    contactId: contact.id,
    universe: contact.universe,
    asOf: asOf.toISOString(),
    inputFingerprint: contextFingerprint(p, config.engineVersion, asOf),
    timeline,
    timelineTotal: events.length,
    facts,
    inferences: [],
    unknowns,
    conflicts,
    stage,
    interruption,
    sufficiency: { level, score, breakdown },
    strategy,
    strategyReason,
    requiresHumanReview: contact.hasSensitiveData,
    usableForMessage: {
      factIds: strategy === 'neutral' ? [] : facts.map((f) => f.id),
      inferenceIds: [],
    },
  });
}

function deriveStage(
  p: ContextProjection,
  asOf: Date,
  config: ContextEngineConfig,
): { stage: string; interruption: string } {
  const { contact, events } = p;
  const deal = latestDeal(p.deals);
  const lastEvent = events.length ? events[events.length - 1]! : null;
  const lastInbound = [...events].reverse().find((e) => e.direction === 'inbound');
  const proposalEvent = [...events].reverse().find((e) => e.type === 'proposal');
  const purchaseEvent = [...events].reverse().find((e) => e.type === 'purchase');
  const wonDeal = p.deals.some((d) => d.status === 'won');
  const d = config.interruptionDays;

  if (contact.universe === 'customer') {
    const lastPurchaseAt =
      purchaseEvent?.occurredAt ??
      [...p.deals]
        .filter((x) => x.status === 'won' && x.closedAt)
        .map((x) => x.closedAt!)
        .sort()
        .at(-1) ??
      null;
    if (!lastPurchaseAt && !wonDeal) return { stage: 'unknown', interruption: 'unknown' };
    if (lastPurchaseAt) {
      const age = daysBetween(lastPurchaseAt, asOf);
      if (age >= d.relationshipLapsed) {
        return { stage: 'customer_inactive', interruption: 'relationship_lapsed' };
      }
      if (age >= d.inactiveCustomer) {
        return { stage: 'customer_inactive', interruption: 'inactive_customer' };
      }
    }
    return { stage: 'customer_active', interruption: 'unknown' };
  }

  // lead
  if (deal?.status === 'lost') {
    return {
      stage: 'lost',
      interruption: proposalEvent ? 'proposal_rejected' : 'deal_lost',
    };
  }
  if (deal?.status === 'won') return { stage: 'won', interruption: 'unknown' };
  if (proposalEvent) {
    const answeredAfter = lastInbound && lastInbound.occurredAt > proposalEvent.occurredAt;
    if (!answeredAfter && daysBetween(proposalEvent.occurredAt, asOf) >= d.proposalNoResponse) {
      return { stage: 'proposal', interruption: 'proposal_no_response' };
    }
    return { stage: 'proposal', interruption: 'unknown' };
  }
  if (
    p.deals.some((x) => x.status === 'open' && (x.stage === 'proposal' || x.stage === 'proposta'))
  ) {
    // Etapa mais avançada entre as abertas; sem data da proposta, não
    // afirmar ausência de resposta.
    return { stage: 'proposal', interruption: 'unknown' };
  }
  if (deal?.status === 'open') {
    if (
      lastInbound &&
      daysBetween(lastInbound.occurredAt, asOf) >= d.stoppedResponding &&
      lastEvent &&
      lastEvent.direction === 'outbound'
    ) {
      return { stage: 'negotiating', interruption: 'stopped_responding' };
    }
    return { stage: 'negotiating', interruption: 'negotiation_no_proposal' };
  }
  if (events.length > 0 || contact.lastInteractionAt) {
    if (
      lastInbound &&
      daysBetween(lastInbound.occurredAt, asOf) >= d.stoppedResponding &&
      lastEvent?.direction === 'outbound'
    ) {
      return { stage: 'contacted', interruption: 'stopped_responding' };
    }
    return { stage: 'contacted', interruption: 'contacted_no_progress' };
  }
  if (contact.lifecycleStage) return { stage: 'unknown', interruption: 'unknown' };
  return { stage: 'new', interruption: 'never_contacted' };
}

/**
 * Validação de evidência contra a projeção (D-2): toda referência precisa
 * existir na projeção do próprio contato/empresa. Retorna os erros; lista
 * vazia = pacote íntegro. Gate absoluto do conjunto de referência.
 */
export function validatePackageEvidence(
  pkg: ContextPackage,
  projection: ContextProjection,
): string[] {
  const p = sortProjection(projection);
  const valid = new Set<string>([
    `contact:${p.contact.id}`,
    ...(p.company ? [`company:${p.company.id}`] : []),
    ...p.deals.map((x) => `deal:${x.id}`),
    ...p.events.map((x) => `timeline_event:${x.id}`),
    ...p.observations.map((x) => `field_observation:${x.id}`),
  ]);
  const errors: string[] = [];
  for (const fact of pkg.facts) {
    if (fact.evidence.length === 0) errors.push(`${fact.id}: fato sem evidência`);
    for (const ev of fact.evidence) {
      if (!valid.has(`${ev.type}:${ev.id}`)) {
        errors.push(`${fact.id}: evidência inexistente ${ev.type}:${ev.id}`);
      }
    }
  }
  for (const inf of pkg.inferences) {
    if (inf.evidence.length === 0) errors.push(`${inf.id}: inferência sem evidência`);
    for (const ev of inf.evidence) {
      if (!valid.has(`${ev.type}:${ev.id}`)) {
        errors.push(`${inf.id}: evidência inexistente ${ev.type}:${ev.id}`);
      }
    }
  }
  return errors;
}
