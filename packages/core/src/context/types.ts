import { z } from 'zod';

/**
 * Etapa 2.8 — Context Engine v1 determinístico (decisões D-1–D-9 aprovadas
 * por Marlon em 2026-12-12).
 *
 * Contrato de saída `ContextPackage` (docs/architecture/context-engine.md
 * §4, com os ajustes da especificação 2.8): evidência tipada (D-2),
 * `asOf`, `inputFingerprint`, `requiresHumanReview`, `strategyReason` como
 * código de regra e timeline resumida sem texto livre. Fato, inferência e
 * desconhecido são estruturas separadas; na v1 `inferences` é sempre `[]`
 * (D-3) — o tipo existe para a 2.10.
 */

/**
 * 1.1.0 (endurecimento pós-2.8): limiares por dia-calendário UTC e recorte
 * point-in-time do `asOf` mudam o pacote para a mesma entrada — versão nova
 * para o dedupe nunca reusar snapshot da semântica anterior.
 * 1.1.1 (resíduos pós-teste da demo): frase do fato de etapa traduz a
 * situação do negócio e rotula situação × etapa; versão nova para snapshots
 * antigos serem reconstruídos com o texto corrigido.
 */
export const CONTEXT_ENGINE_VERSION = 'context@1.1.1';

export const evidenceSchema = z.object({
  type: z.enum(['timeline_event', 'deal', 'field_observation', 'contact', 'company']),
  id: z.uuid(),
});
export type EvidenceRef = z.infer<typeof evidenceSchema>;

export const FACT_KINDS = [
  'last_interaction',
  'product_interest',
  'proposal_sent',
  'loss_reason',
  'purchase',
  'meeting',
  'owner',
  'company',
  'stage',
] as const;
export type FactKind = (typeof FACT_KINDS)[number];

export const factSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(FACT_KINDS),
  /** Frase neutra gerada por template de valores estruturados — nunca texto livre. */
  statement: z.string().min(1),
  value: z.unknown().optional(),
  /** D-2: ao menos uma evidência tipada; fato sem evidência não constrói. */
  evidence: z.array(evidenceSchema).min(1),
  origin: z.literal('structured'),
});
export type Fact = z.infer<typeof factSchema>;

/** Tipo pronto para a 2.10 (D-3): na v1 a lista é sempre vazia. */
export const inferenceSchema = z.object({
  id: z.string().min(1),
  statement: z.string().min(1),
  rationale: z.string().min(1),
  evidence: z.array(evidenceSchema).min(1),
  confidence: z.number().min(0).max(1),
  usableInMessage: z.boolean(),
});
export type Inference = z.infer<typeof inferenceSchema>;

export const unknownSchema = z.object({
  field: z.string().min(1),
  impact: z.enum(['high', 'medium', 'low']),
});
export type Unknown = z.infer<typeof unknownSchema>;

export const timelineItemSchema = z.object({
  id: z.uuid(),
  type: z.string().min(1),
  direction: z.enum(['inbound', 'outbound']).nullable(),
  occurredAt: z.iso.datetime(),
  dealId: z.uuid().nullable(),
});
export type TimelineItem = z.infer<typeof timelineItemSchema>;

export const contextPackageSchema = z.object({
  engineVersion: z.literal(CONTEXT_ENGINE_VERSION),
  contactId: z.uuid(),
  universe: z.enum(['customer', 'lead']),
  asOf: z.iso.datetime(),
  inputFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  timeline: z.array(timelineItemSchema),
  timelineTotal: z.number().int().min(0),
  facts: z.array(factSchema),
  inferences: z.array(inferenceSchema),
  unknowns: z.array(unknownSchema),
  /** Códigos de conflito entre fontes (perdem o sinal de consistência). */
  conflicts: z.array(z.string().min(1)),
  stage: z.string().min(1),
  interruption: z.string().min(1),
  sufficiency: z.object({
    level: z.enum(['sufficient', 'partial', 'insufficient']),
    score: z.number().int().min(0).max(100),
    breakdown: z.record(z.string(), z.number().int().min(0)),
  }),
  strategy: z.enum(['contextual', 'partial_contextual', 'neutral']),
  strategyReason: z.string().min(1),
  requiresHumanReview: z.boolean(),
  usableForMessage: z.object({
    factIds: z.array(z.string()),
    inferenceIds: z.array(z.string()),
  }),
});
export type ContextPackage = z.infer<typeof contextPackageSchema>;

// ---------------------------------------------------------------------------
// Projeção de entrada (D-5): o máximo que o engine pode ler. Sem `raw`, sem
// staging, sem texto livre (`summary`/`body`/`author`/`loss_reason_raw`),
// sem canais/permissões/supressões. Eventos sensíveis nem chegam aqui — a
// consulta do serviço filtra `sensitivity = 'normal'`.
// ---------------------------------------------------------------------------

export type ContactProjection = {
  id: string;
  universe: 'customer' | 'lead';
  lifecycleStage: string | null;
  ownerName: string | null;
  lastInteractionAt: string | null;
  hasSensitiveData: boolean;
  companyId: string | null;
};

export type CompanyProjection = {
  id: string;
  name: string;
  segment: string | null;
};

export type DealProjection = {
  id: string;
  title: string | null;
  stage: string | null;
  status: string | null;
  amount: string | null;
  currency: string | null;
  productNames: string[];
  lossReasonCode: string | null;
  openedAt: string | null;
  closedAt: string | null;
};

export type EventProjection = {
  id: string;
  type: string;
  direction: 'inbound' | 'outbound' | null;
  occurredAt: string;
  dealId: string | null;
  /** Existência de conteúdo — o texto em si nunca é lido (D-5). */
  hasSummary: boolean;
  hasBody: boolean;
};

export type ObservationProjection = {
  id: string;
  entityType: 'contact' | 'company' | 'deal';
  entityId: string;
  field: string;
  observedAt: string | null;
  applied: boolean;
};

export type ContextProjection = {
  contact: ContactProjection;
  company: CompanyProjection | null;
  deals: DealProjection[];
  events: EventProjection[];
  observations: ObservationProjection[];
};
