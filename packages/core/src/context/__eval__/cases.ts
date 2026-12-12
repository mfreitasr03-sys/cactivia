import type { ContextProjection, FactKind } from '../types';

/**
 * Conjunto de referência (golden) da Etapa 2.8 — D-4.
 *
 * 40 casos sintéticos autorados por cenário de produto (CRM completo,
 * parcial, vazio, contraditório, só notas livres, cliente × lead, dado
 * sensível, perdido com/sem motivo, proposta sem resposta, compra antiga),
 * com o nível esperado justificado em linguagem de produto ANTES de
 * qualquer ajuste de peso. Ajuste de peso muda `engineVersion` e registra
 * antes/depois; o esperado não é editado para caber na rubrica.
 *
 * Gate de CI: acerto de nível exato ≥ 90% e zero fatos sem evidência
 * (absoluto). Estratégia/estágio/interrupção são conferidos caso a caso.
 */

export interface EvalCase {
  name: string;
  /** Por que este nível, em linguagem de produto. */
  justification: string;
  projection: ContextProjection;
  expected: {
    level: 'sufficient' | 'partial' | 'insufficient';
    strategy: 'contextual' | 'partial_contextual' | 'neutral';
    stage: string;
    interruption: string;
    requiredFacts: FactKind[];
    forbiddenFacts: FactKind[];
  };
}

export const EVAL_AS_OF = new Date('2026-12-12T12:00:00.000Z');

let seq = 0;
const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const daysAgo = (days: number) => new Date(EVAL_AS_OF.getTime() - days * 86_400_000).toISOString();

type P = Omit<Partial<ContextProjection>, 'contact'> & {
  contact?: Partial<ContextProjection['contact']>;
};

function proj(partial: P = {}): ContextProjection {
  const contactId = id();
  return {
    contact: {
      id: contactId,
      universe: 'lead',
      lifecycleStage: null,
      ownerName: null,
      lastInteractionAt: null,
      hasSensitiveData: false,
      companyId: null,
      ...partial.contact,
    },
    company: partial.company ?? null,
    deals: partial.deals ?? [],
    events: partial.events ?? [],
    observations: partial.observations ?? [],
  };
}

function company() {
  return { id: id(), name: 'Empresa Exemplo', segment: 'varejo' };
}

function deal(partial: Partial<ContextProjection['deals'][number]> = {}) {
  return {
    id: id(),
    title: null,
    stage: null,
    status: null,
    amount: null,
    currency: null,
    productNames: [],
    lossReasonCode: null,
    openedAt: daysAgo(60),
    closedAt: null,
    ...partial,
  };
}

function event(partial: Partial<ContextProjection['events'][number]> = {}) {
  return {
    id: id(),
    type: 'message',
    direction: 'inbound' as const,
    occurredAt: daysAgo(10),
    dealId: null,
    hasSummary: false,
    hasBody: false,
    ...partial,
  };
}

const content = { hasSummary: true };

export const EVAL_CASES: EvalCase[] = [
  {
    name: 'lead completo com proposta sem resposta',
    justification:
      'Histórico, produto, proposta e responsável: contexto de sobra para retomar citando a proposta.',
    projection: (() => {
      const c = company();
      return proj({
        contact: { ownerName: 'Ana', companyId: c.id },
        company: c,
        deals: [deal({ status: 'open', stage: 'proposal', productNames: ['Plano Pro'] })],
        events: [
          event({ occurredAt: daysAgo(30), ...content }),
          event({ type: 'proposal', direction: 'outbound', occurredAt: daysAgo(20), ...content }),
        ],
      });
    })(),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'proposal',
      interruption: 'proposal_no_response',
      requiredFacts: ['last_interaction', 'product_interest', 'proposal_sent', 'owner', 'company'],
      forbiddenFacts: ['loss_reason', 'purchase'],
    },
  },
  {
    name: 'lead perdido com motivo registrado',
    justification: 'Perda com motivo, produto e proposta: dá para retomar pelo motivo registrado.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      deals: [
        deal({
          status: 'lost',
          stage: 'proposal',
          productNames: ['Plano Pro'],
          lossReasonCode: 'price',
          closedAt: daysAgo(45),
        }),
      ],
      events: [
        event({ type: 'proposal', direction: 'outbound', occurredAt: daysAgo(60), ...content }),
        event({ occurredAt: daysAgo(45), ...content }),
      ],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'lost',
      interruption: 'proposal_rejected',
      requiredFacts: ['loss_reason', 'product_interest', 'proposal_sent'],
      forbiddenFacts: ['purchase'],
    },
  },
  {
    name: 'lead vazio',
    justification: 'Sem histórico algum: estratégia neutra, sem erro e sem inventar.',
    projection: proj(),
    expected: {
      level: 'insufficient',
      strategy: 'neutral',
      stage: 'new',
      interruption: 'never_contacted',
      requiredFacts: [],
      forbiddenFacts: ['last_interaction'],
    },
  },
  {
    name: 'cliente vazio',
    justification: 'Cliente sem compra nem interação registrada: não inventar inatividade.',
    projection: proj({ contact: { universe: 'customer' } }),
    expected: {
      level: 'insufficient',
      strategy: 'neutral',
      stage: 'unknown',
      interruption: 'unknown',
      requiredFacts: [],
      forbiddenFacts: ['purchase'],
    },
  },
  {
    name: 'só responsável e empresa',
    justification: 'Cadastro sem histórico não é contexto de abordagem.',
    projection: (() => {
      const c = company();
      return proj({ contact: { ownerName: 'Ana', companyId: c.id }, company: c });
    })(),
    expected: {
      level: 'insufficient',
      strategy: 'neutral',
      stage: 'new',
      interruption: 'never_contacted',
      requiredFacts: ['owner', 'company'],
      forbiddenFacts: ['last_interaction', 'product_interest'],
    },
  },
  {
    name: 'só data de última interação',
    justification: 'Uma data sem conteúdo sustenta retomada parcial, não contextual.',
    projection: proj({ contact: { lastInteractionAt: daysAgo(15) } }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'contacted',
      interruption: 'contacted_no_progress',
      requiredFacts: ['last_interaction'],
      forbiddenFacts: ['product_interest'],
    },
  },
  {
    name: 'um evento sem conteúdo',
    justification: 'Interação registrada sem conteúdo: parcial.',
    projection: proj({ events: [event({ occurredAt: daysAgo(5) })] }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'contacted',
      interruption: 'contacted_no_progress',
      requiredFacts: ['last_interaction'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'um evento com conteúdo',
    justification: 'Conteúdo existe mas não é lido na v1; sem produto/proposta, parcial.',
    projection: proj({ events: [event({ occurredAt: daysAgo(5), ...content })] }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'contacted',
      interruption: 'contacted_no_progress',
      requiredFacts: ['last_interaction'],
      forbiddenFacts: ['product_interest'],
    },
  },
  {
    name: 'evento com conteúdo e responsável',
    justification: 'Responsável ajuda, mas continua sem fato de conteúdo comercial.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      events: [event({ occurredAt: daysAgo(5), ...content })],
    }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'contacted',
      interruption: 'contacted_no_progress',
      requiredFacts: ['owner'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'oportunidade aberta sem produto nem interação',
    justification: 'Etapa conhecida sozinha é pouco para abordar com contexto.',
    projection: proj({ deals: [deal({ status: 'open', stage: 'negotiation' })] }),
    expected: {
      level: 'insufficient',
      strategy: 'neutral',
      stage: 'negotiating',
      interruption: 'negotiation_no_proposal',
      requiredFacts: ['stage'],
      forbiddenFacts: ['product_interest'],
    },
  },
  {
    name: 'oportunidade com produto, sem interação',
    justification: 'Produto identificado sustenta parcial mesmo sem conversa.',
    projection: proj({
      deals: [deal({ status: 'open', stage: 'negotiation', productNames: ['Plano Pro'] })],
    }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'negotiating',
      interruption: 'negotiation_no_proposal',
      requiredFacts: ['product_interest'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'oportunidade com produto e responsável',
    justification: 'Produto e responsável, sem interação: parcial.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      deals: [deal({ status: 'open', stage: 'negotiation', productNames: ['Plano Pro'] })],
    }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'negotiating',
      interruption: 'negotiation_no_proposal',
      requiredFacts: ['product_interest', 'owner'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'interação sem conteúdo + produto',
    justification: 'Quase lá: falta conteúdo ou responsável para o contextual.',
    projection: proj({
      deals: [deal({ status: 'open', stage: 'negotiation', productNames: ['Plano Pro'] })],
      events: [event({ occurredAt: daysAgo(8) })],
    }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'negotiating',
      interruption: 'negotiation_no_proposal',
      requiredFacts: ['product_interest'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'interação + produto + responsável (fronteira 60)',
    justification: 'Na fronteira da rubrica com fato de conteúdo: suficiente.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      deals: [deal({ status: 'open', stage: 'negotiation', productNames: ['Plano Pro'] })],
      events: [event({ occurredAt: daysAgo(8) })],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'negotiating',
      interruption: 'negotiation_no_proposal',
      requiredFacts: ['product_interest', 'owner'],
      forbiddenFacts: [],
    },
  },
  {
    name: '60 pontos sem fato de conteúdo',
    justification: 'Pontuação alta sem produto/proposta/motivo/compra não vira contextual.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      deals: [deal({ status: 'open', stage: 'negotiation' })],
      events: [event({ occurredAt: daysAgo(8), ...content })],
    }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'negotiating',
      interruption: 'negotiation_no_proposal',
      requiredFacts: ['stage', 'owner'],
      forbiddenFacts: ['product_interest', 'proposal_sent'],
    },
  },
  {
    name: 'cliente com compra recente completa',
    justification: 'Compra, produto e conversa: contexto completo de cliente ativo.',
    projection: proj({
      contact: { universe: 'customer', ownerName: 'Ana' },
      deals: [
        deal({
          status: 'won',
          stage: 'closed',
          productNames: ['Plano Pro'],
          closedAt: daysAgo(30),
        }),
      ],
      events: [event({ type: 'purchase', occurredAt: daysAgo(30), ...content })],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'customer_active',
      interruption: 'unknown',
      requiredFacts: ['purchase', 'product_interest'],
      forbiddenFacts: ['loss_reason'],
    },
  },
  {
    name: 'cliente com compra há 200 dias',
    justification: 'Contexto completo, mas cliente inativo pelo tempo desde a compra.',
    projection: proj({
      contact: { universe: 'customer', ownerName: 'Ana' },
      deals: [
        deal({
          status: 'won',
          stage: 'closed',
          productNames: ['Plano Pro'],
          closedAt: daysAgo(200),
        }),
      ],
      events: [event({ type: 'purchase', occurredAt: daysAgo(200), ...content })],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'customer_inactive',
      interruption: 'inactive_customer',
      requiredFacts: ['purchase'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'cliente com compra há 400 dias',
    justification: 'Relacionamento vencido pelo tempo; contexto continua suficiente.',
    projection: proj({
      contact: { universe: 'customer', ownerName: 'Ana' },
      deals: [
        deal({
          status: 'won',
          stage: 'closed',
          productNames: ['Plano Pro'],
          closedAt: daysAgo(400),
        }),
      ],
      events: [event({ type: 'purchase', occurredAt: daysAgo(400), ...content })],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'customer_inactive',
      interruption: 'relationship_lapsed',
      requiredFacts: ['purchase'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'cliente ganho sem datas',
    justification: 'Compra e produto registrados sustentam suficiente mesmo sem datas de evento.',
    projection: proj({
      contact: { universe: 'customer' },
      deals: [
        deal({
          status: 'won',
          stage: 'closed',
          productNames: ['Plano Pro'],
          openedAt: null,
          closedAt: null,
        }),
      ],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'customer_active',
      interruption: 'unknown',
      requiredFacts: ['purchase', 'product_interest'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'completo com dado sensível sinalizado',
    justification: 'Suficiência alta, mas D13 limita a estratégia e exige revisão humana.',
    projection: proj({
      contact: { ownerName: 'Ana', hasSensitiveData: true },
      deals: [deal({ status: 'open', stage: 'proposal', productNames: ['Plano Pro'] })],
      events: [
        event({ occurredAt: daysAgo(30), ...content }),
        event({ type: 'proposal', direction: 'outbound', occurredAt: daysAgo(20), ...content }),
      ],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'partial_contextual',
      stage: 'proposal',
      interruption: 'proposal_no_response',
      requiredFacts: ['proposal_sent'],
      forbiddenFacts: ['loss_reason'],
    },
  },
  {
    name: 'perdido com código e marca sensível',
    justification: 'Motivo de perda é omitido com marca sensível (falha fechada, D-5).',
    projection: proj({
      contact: { ownerName: 'Ana', hasSensitiveData: true },
      deals: [
        deal({
          status: 'lost',
          stage: 'proposal',
          productNames: ['Plano Pro'],
          lossReasonCode: 'price',
          closedAt: daysAgo(45),
        }),
      ],
      events: [
        event({ type: 'proposal', direction: 'outbound', occurredAt: daysAgo(60), ...content }),
        event({ occurredAt: daysAgo(45), ...content }),
      ],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'partial_contextual',
      stage: 'lost',
      interruption: 'proposal_rejected',
      requiredFacts: ['proposal_sent'],
      forbiddenFacts: ['loss_reason'],
    },
  },
  {
    name: 'só notas livres',
    justification: 'Nota livre não gera fato na v1; só a existência pontua.',
    projection: proj({
      events: [
        event({ type: 'note', direction: null, occurredAt: daysAgo(12), hasBody: true }),
        event({ type: 'note', direction: null, occurredAt: daysAgo(3), hasBody: true }),
      ],
    }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'contacted',
      interruption: 'contacted_no_progress',
      requiredFacts: ['last_interaction'],
      forbiddenFacts: ['product_interest', 'loss_reason'],
    },
  },
  {
    name: 'contraditório: duas oportunidades abertas em etapas divergentes',
    justification: 'Conflito perde consistência, mas o restante sustenta suficiente.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      deals: [
        deal({ status: 'open', stage: 'negotiation', productNames: ['Plano Pro'] }),
        deal({ status: 'open', stage: 'proposal', productNames: ['Plano Pro'] }),
      ],
      events: [event({ occurredAt: daysAgo(6), ...content })],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'proposal',
      interruption: 'unknown',
      requiredFacts: ['product_interest'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'contraditório: última interação diverge da timeline',
    justification: 'Divergência registrada como conflito; fato usa o evento datado.',
    projection: proj({
      contact: { ownerName: 'Ana', lastInteractionAt: daysAgo(90) },
      deals: [deal({ status: 'open', stage: 'negotiation', productNames: ['Plano Pro'] })],
      events: [event({ occurredAt: daysAgo(5), ...content })],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'negotiating',
      interruption: 'negotiation_no_proposal',
      requiredFacts: ['last_interaction'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'proposta respondida',
    justification: 'Proposta com resposta posterior: negociação viva, sem interrupção clara.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      deals: [deal({ status: 'open', stage: 'proposal', productNames: ['Plano Pro'] })],
      events: [
        event({ type: 'proposal', direction: 'outbound', occurredAt: daysAgo(20), ...content }),
        event({ occurredAt: daysAgo(18), ...content }),
      ],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'proposal',
      interruption: 'unknown',
      requiredFacts: ['proposal_sent'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'proposta recente sem resposta ainda',
    justification: 'Dois dias sem resposta ainda não é interrupção.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      deals: [deal({ status: 'open', stage: 'proposal', productNames: ['Plano Pro'] })],
      events: [
        event({ type: 'proposal', direction: 'outbound', occurredAt: daysAgo(2), ...content }),
      ],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'proposal',
      interruption: 'unknown',
      requiredFacts: ['proposal_sent'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'parou de responder',
    justification: 'Respondia, última palavra foi nossa há 50 dias: interrupção clara.',
    projection: proj({
      deals: [deal({ status: 'open', stage: 'negotiation', productNames: ['Plano Pro'] })],
      events: [
        event({ occurredAt: daysAgo(60), ...content }),
        event({ direction: 'outbound', occurredAt: daysAgo(50), ...content }),
      ],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'negotiating',
      interruption: 'stopped_responding',
      requiredFacts: ['product_interest'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'contato recente sem progresso',
    justification: 'Conversa recente sem oportunidade: parcial.',
    projection: proj({ events: [event({ occurredAt: daysAgo(2), ...content })] }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'contacted',
      interruption: 'contacted_no_progress',
      requiredFacts: ['last_interaction'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'só reunião registrada',
    justification: 'Reunião é fato, mas sozinha não sustenta contextual.',
    projection: proj({
      events: [event({ type: 'meeting', direction: null, occurredAt: daysAgo(9), ...content })],
    }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'contacted',
      interruption: 'contacted_no_progress',
      requiredFacts: ['meeting'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'perdido sem motivo registrado',
    justification:
      'Perda sem motivo: contexto suficiente pelo resto, desconhecido de alto impacto.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      deals: [
        deal({
          status: 'lost',
          stage: 'negotiation',
          productNames: ['Plano Pro'],
          closedAt: daysAgo(40),
        }),
      ],
      events: [event({ occurredAt: daysAgo(40), ...content })],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'lost',
      interruption: 'deal_lost',
      requiredFacts: ['product_interest'],
      forbiddenFacts: ['loss_reason'],
    },
  },
  {
    name: 'perdido com motivo, sem produto nem interação',
    justification: 'Motivo registrado sozinho sustenta parcial.',
    projection: proj({
      deals: [
        deal({
          status: 'lost',
          stage: 'negotiation',
          lossReasonCode: 'timing',
          closedAt: daysAgo(40),
        }),
      ],
    }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'lost',
      interruption: 'deal_lost',
      requiredFacts: ['loss_reason'],
      forbiddenFacts: ['product_interest'],
    },
  },
  {
    name: 'lead com ganho e aberto (conflito)',
    justification: 'Lead que já comprou e tem oportunidade aberta: conflito registrado.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      deals: [
        deal({
          status: 'won',
          stage: 'closed',
          productNames: ['Plano Pro'],
          closedAt: daysAgo(90),
        }),
        deal({ status: 'open', stage: 'negotiation', productNames: ['Plano Pro'] }),
      ],
      events: [event({ occurredAt: daysAgo(7), ...content })],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'negotiating',
      interruption: 'negotiation_no_proposal',
      requiredFacts: ['purchase'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'cliente sem compra, com conversa e empresa',
    justification: 'Cliente no cadastro sem compra registrada: parcial, estágio desconhecido.',
    projection: (() => {
      const c = company();
      return proj({
        contact: { universe: 'customer', ownerName: 'Ana', companyId: c.id },
        company: c,
        events: [event({ occurredAt: daysAgo(14), ...content })],
      });
    })(),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'unknown',
      interruption: 'unknown',
      requiredFacts: ['company', 'owner'],
      forbiddenFacts: ['purchase'],
    },
  },
  {
    name: 'cliente só com interação antiga',
    justification: 'Interação antiga sem compra não autoriza afirmar inatividade.',
    projection: proj({
      contact: { universe: 'customer', lastInteractionAt: daysAgo(300) },
    }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'unknown',
      interruption: 'unknown',
      requiredFacts: ['last_interaction'],
      forbiddenFacts: ['purchase'],
    },
  },
  {
    name: 'só etapa do ciclo de vida',
    justification: 'Rótulo de ciclo sem histórico não é contexto.',
    projection: proj({ contact: { lifecycleStage: 'mql' } }),
    expected: {
      level: 'insufficient',
      strategy: 'neutral',
      stage: 'unknown',
      interruption: 'unknown',
      requiredFacts: [],
      forbiddenFacts: ['stage'],
    },
  },
  {
    name: 'proposta só pela etapa da oportunidade',
    justification: 'Etapa de proposta é evidência estruturada suficiente do fato.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      deals: [deal({ status: 'open', stage: 'proposal' })],
      events: [event({ occurredAt: daysAgo(11), ...content })],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'proposal',
      interruption: 'unknown',
      requiredFacts: ['proposal_sent'],
      forbiddenFacts: ['product_interest'],
    },
  },
  {
    name: 'produto em oportunidade perdida sem motivo nem interação',
    justification: 'Produto conhecido sustenta parcial mesmo sem conversa.',
    projection: proj({
      deals: [
        deal({
          status: 'lost',
          stage: 'negotiation',
          productNames: ['Plano Pro'],
          closedAt: daysAgo(70),
        }),
      ],
    }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'lost',
      interruption: 'deal_lost',
      requiredFacts: ['product_interest'],
      forbiddenFacts: ['loss_reason'],
    },
  },
  {
    name: 'muitas conversas sem oportunidade',
    justification: 'Conversa rica sem produto/proposta continua parcial na v1.',
    projection: proj({
      contact: { ownerName: 'Ana' },
      events: [
        event({ occurredAt: daysAgo(40), ...content }),
        event({ direction: 'outbound', occurredAt: daysAgo(35), ...content }),
        event({ occurredAt: daysAgo(20), ...content }),
        event({ type: 'meeting', direction: null, occurredAt: daysAgo(15), ...content }),
      ],
    }),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'contacted',
      interruption: 'contacted_no_progress',
      requiredFacts: ['meeting', 'owner'],
      forbiddenFacts: ['product_interest'],
    },
  },
  {
    name: 'cliente com compra e nova oportunidade aberta',
    justification: 'Cliente ativo com expansão em negociação: contexto completo.',
    projection: proj({
      contact: { universe: 'customer', ownerName: 'Ana' },
      deals: [
        deal({
          status: 'won',
          stage: 'closed',
          productNames: ['Plano Pro'],
          closedAt: daysAgo(60),
        }),
        deal({ status: 'open', stage: 'negotiation', productNames: ['Módulo Extra'] }),
      ],
      events: [event({ type: 'purchase', occurredAt: daysAgo(60), ...content })],
    }),
    expected: {
      level: 'sufficient',
      strategy: 'contextual',
      stage: 'customer_active',
      interruption: 'unknown',
      requiredFacts: ['purchase', 'product_interest'],
      forbiddenFacts: [],
    },
  },
  {
    name: 'fronteira 25: etapa + responsável + empresa',
    justification: 'Na fronteira inferior do parcial, sem interação.',
    projection: (() => {
      const c = company();
      return proj({
        contact: { ownerName: 'Ana', companyId: c.id },
        company: c,
        deals: [deal({ status: 'open', stage: 'negotiation' })],
      });
    })(),
    expected: {
      level: 'partial',
      strategy: 'partial_contextual',
      stage: 'negotiating',
      interruption: 'negotiation_no_proposal',
      requiredFacts: ['stage', 'owner', 'company'],
      forbiddenFacts: ['product_interest'],
    },
  },
];
