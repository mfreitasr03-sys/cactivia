/**
 * Contratos do módulo `ingestion` (Etapa 2, PR 2.4; docs/development/etapa-2.md §11).
 *
 * Fluxo independente da origem:
 *   [adaptador de origem] → SourceRecord → [mapeamento + normalização + validação]
 *   → CanonicalCandidate → [persistência, PR 2.5] → [Context Engine, PR 2.8]
 *
 * O CSV é o primeiro adaptador. Um conector de CRM futuro só precisa produzir
 * SourceRecord; não há interface genérica de conector nem registro de adaptadores.
 */

export type ImportKind = 'contacts' | 'activities';

/** De onde veio o registro. `file`: CSV (PR 2.4). `api`: reservado a conectores futuros. */
export type SourceRef =
  { type: 'file'; importJobId: string; rowNumber: number } | { type: 'api'; externalId: string };

export interface SourceOrigin {
  dataSourceId: string;
  ref: SourceRef;
}

export type IssueLevel = 'row' | 'field';

/** `row`: a linha é inválida. `field`: o valor do campo é descartado; a linha segue. */
export interface Issue {
  level: IssueLevel;
  code: string;
  field?: string;
  detail?: string;
}

/** Registro bruto, antes do mapeamento. Campos por nome de coluna (CSV) ou de atributo (API). */
export interface SourceRecord {
  kind: ImportKind;
  origin: SourceOrigin;
  fields: Readonly<Record<string, string | null>>;
  /** Problemas estruturais detectados pelo adaptador (ex.: número de colunas). */
  issues?: readonly Issue[];
  /** Registro sem nenhum valor: vira `skipped`. */
  empty?: boolean;
}

/** Suposição aplicada na normalização (D7, C3): sempre registrada, nunca silenciosa. */
export interface Assumption {
  field: string;
  kind: 'timezone' | 'country_code' | 'currency';
  value: string;
}

export type Channel = 'email' | 'whatsapp' | 'phone';
export type Universe = 'customer' | 'lead';
export type DealStatus = 'open' | 'won' | 'lost';
export type EventType =
  | 'call'
  | 'email'
  | 'message'
  | 'meeting'
  | 'proposal'
  | 'note'
  | 'stage_change'
  | 'purchase'
  | 'other';
export type Direction = 'inbound' | 'outbound';
export type Purpose = 'commercial_reactivation' | 'service_followup';
export type LegalBasis = 'consent' | 'legitimate_interest' | 'contract';

/** Chaves exatas de identidade, na ordem do D4: id externo → e-mail → telefone. */
export interface IdentityKeys {
  externalId: string | null;
  emails: string[];
  phones: string[];
}

export interface ContactData {
  externalId: string | null;
  fullName: string | null;
  firstName: string | null;
  universe: Universe | null;
  lifecycleStage: string | null;
  ownerName: string | null;
  lastInteractionAt: string | null;
  channels: { channel: Channel; value: string }[];
  company: {
    externalId: string | null;
    name: string;
    nameNormalized: string;
    document: string | null;
    segment: string | null;
  } | null;
  deal: {
    externalId: string | null;
    title: string | null;
    stage: string | null;
    status: DealStatus | null;
    statusRaw: string | null;
    amount: string | null;
    currency: string | null;
    productNames: string[];
    lossReasonRaw: string | null;
    openedAt: string | null;
    closedAt: string | null;
  } | null;
  /**
   * Evidência de permissão informada na linha. Só normalizada: nada aqui concede
   * permissão. A decisão é das tabelas de política (PR 2.3) e dos serviços (PR 2.5/2.7).
   */
  permissionEvidence: {
    purpose: Purpose;
    legalBasis: LegalBasis;
    capturedAt: string;
    evidence: string;
  } | null;
}

export interface ActivityData {
  contactRef: IdentityKeys;
  type: EventType;
  typeRaw: string | null;
  direction: Direction | null;
  occurredAt: string;
  occurredAtAssumedTz: boolean;
  author: string | null;
  summary: string | null;
  body: string | null;
  sourceRef: string | null;
  dealExternalId: string | null;
}

/** Situação dentro do próprio arquivo (D4). A comparação com o banco é do PR 2.5. */
export interface InFileResult {
  status: 'unique' | 'duplicate_in_file' | 'conflict';
  identityGroup: number | null;
  duplicateOfRow: number | null;
  conflictingRows: number[];
}

interface CandidateBase {
  origin: SourceOrigin;
  /** Valores originais (só colunas mapeadas ou marcadas como restritas; minimização). */
  raw: Record<string, string>;
  status: 'valid' | 'invalid' | 'skipped' | 'duplicate_in_file' | 'conflict';
  issues: Issue[];
  assumptions: Assumption[];
  /** Data de referência da informação na origem (D5), quando houver. */
  observedAt: string | null;
  /**
   * D13: valores de colunas restritas, separados. Não podem alimentar inferência,
   * priorização nem prompts.
   */
  restricted: Record<string, string>;
  hasRestrictedData: boolean;
  inFile: InFileResult;
}

export interface ContactCandidate extends CandidateBase {
  kind: 'contacts';
  identity: IdentityKeys;
  contact: ContactData;
}

export interface ActivityCandidate extends CandidateBase {
  kind: 'activities';
  activity: ActivityData | null;
}

export type CanonicalCandidate = ContactCandidate | ActivityCandidate;

/** Erro estrutural: interrompe a importação inteira. */
export class IngestionError extends Error {
  constructor(
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = 'IngestionError';
  }
}
