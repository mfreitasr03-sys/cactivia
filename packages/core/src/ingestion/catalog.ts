import type { ImportKind } from './types';
import { comparisonKey } from './normalize/text';

/** Campos canônicos aceitos em `column_map.fields`, por tipo de arquivo (D2). */
export const CONTACT_FIELDS = [
  'external_id',
  'full_name',
  'first_name',
  'email',
  'email_secondary',
  'phone',
  'phone_secondary',
  'whatsapp',
  'universe',
  'lifecycle_stage',
  'owner_name',
  'last_interaction_at',
  'updated_at',
  'company_external_id',
  'company_name',
  'company_document',
  'company_segment',
  'deal_external_id',
  'deal_title',
  'deal_stage',
  'deal_status',
  'deal_amount',
  'deal_currency',
  'deal_products',
  'deal_loss_reason',
  'deal_opened_at',
  'deal_closed_at',
  'permission_purpose',
  'permission_legal_basis',
  'permission_captured_at',
  'permission_evidence',
] as const;

export const ACTIVITY_FIELDS = [
  'contact_external_id',
  'contact_email',
  'contact_phone',
  'activity_external_id',
  'type',
  'direction',
  'occurred_at',
  'author',
  'summary',
  'body',
  'deal_external_id',
  'updated_at',
] as const;

export type ContactField = (typeof CONTACT_FIELDS)[number];
export type ActivityField = (typeof ACTIVITY_FIELDS)[number];
export type CanonicalField = ContactField | ActivityField;

export const FIELDS: Record<ImportKind, readonly string[]> = {
  contacts: CONTACT_FIELDS,
  activities: ACTIVITY_FIELDS,
};

/**
 * Lista branca da nova direção do produto: a importação só grava nome,
 * telefone, e-mail, empresa e contexto de follow-ups. Os únicos campos fora
 * desse desenho são o mínimo operacional sem o qual o produto não funciona
 * com segurança: identificador externo (dedupe), universo (schema da lista)
 * e evidência de permissão (elegibilidade fail-closed). Todo o resto —
 * negócio, valor, estágio, documento/segmento da empresa, colunas restritas —
 * é descartado na fronteira do mapeamento, antes de candidato/staging/raw,
 * e entra no relatório de colunas ignoradas. O arquivo original enviado
 * fica retido até o expurgo (30 dias após a conclusão, provisório PD-13). Dados legados já gravados não são
 * apagados por esta fatia; eles só deixam de alimentar a prioridade.
 */
export const WHITELIST_FIELDS: Record<ImportKind, readonly string[]> = {
  contacts: [
    'external_id',
    'full_name',
    'first_name',
    'email',
    'email_secondary',
    'phone',
    'phone_secondary',
    'whatsapp',
    'universe',
    'owner_name',
    'last_interaction_at',
    'updated_at',
    'company_name',
    'permission_purpose',
    'permission_legal_basis',
    'permission_captured_at',
    'permission_evidence',
  ],
  activities: [
    'contact_external_id',
    'contact_email',
    'contact_phone',
    'activity_external_id',
    'type',
    'direction',
    'occurred_at',
    'author',
    'summary',
    'body',
    'updated_at',
  ],
};

export const isWhitelistedField = (kind: ImportKind, field: string) =>
  WHITELIST_FIELDS[kind].includes(field);

export const CONTACT_IDENTITY_FIELDS = [
  'external_id',
  'email',
  'email_secondary',
  'phone',
  'phone_secondary',
  'whatsapp',
] as const;
export const ACTIVITY_IDENTITY_FIELDS = [
  'contact_external_id',
  'contact_email',
  'contact_phone',
] as const;

/**
 * Sinônimos de cabeçalho (pt/en) para sugerir o mapeamento (A8). Comparação por
 * `comparisonKey`. Sugestão apenas: o mapeamento final é sempre explícito.
 */
export const SYNONYMS: Partial<Record<CanonicalField, string[]>> = {
  external_id: ['id', 'codigo', 'código', 'id do contato', 'contact id', 'record id', 'id externo'],
  full_name: ['nome', 'nome completo', 'name', 'full name', 'contato', 'cliente'],
  first_name: ['primeiro nome', 'first name'],
  email: ['email', 'e-mail', 'e mail', 'email principal', 'email address'],
  email_secondary: ['email secundario', 'e-mail secundário', 'email 2', 'outro email'],
  phone: ['telefone', 'fone', 'phone', 'telefone principal', 'phone number'],
  phone_secondary: ['telefone 2', 'telefone secundario', 'outro telefone'],
  whatsapp: ['whatsapp', 'celular', 'mobile', 'whats', 'telefone celular'],
  universe: ['tipo', 'tipo de contato', 'lifecycle', 'cliente ou lead'],
  lifecycle_stage: ['estagio', 'estágio', 'fase do ciclo', 'lifecycle stage'],
  owner_name: ['responsavel', 'responsável', 'vendedor', 'owner', 'proprietario'],
  last_interaction_at: [
    'ultima interacao',
    'última interação',
    'ultimo contato',
    'last activity date',
  ],
  updated_at: [
    'atualizado em',
    'ultima atualizacao',
    'última atualização',
    'last modified',
    'updated at',
  ],
  company_name: [
    'empresa',
    'razao social',
    'razão social',
    'company',
    'company name',
    'organizacao',
  ],
  company_document: ['cnpj'],
  company_segment: ['segmento', 'setor', 'industry'],
  deal_external_id: ['id do negocio', 'id da oportunidade', 'deal id'],
  deal_title: ['negocio', 'negócio', 'oportunidade', 'deal', 'deal name', 'titulo'],
  deal_stage: ['etapa', 'etapa do funil', 'deal stage', 'pipeline stage'],
  deal_status: ['status', 'situacao', 'situação', 'deal status'],
  deal_amount: ['valor', 'valor do negocio', 'amount', 'deal value'],
  deal_currency: ['moeda', 'currency'],
  deal_products: ['produtos', 'produto', 'products'],
  deal_loss_reason: ['motivo da perda', 'motivo de perda', 'lost reason'],
  deal_opened_at: ['data de criacao', 'data de abertura', 'created at', 'create date'],
  deal_closed_at: ['data de fechamento', 'close date', 'closed at'],
  contact_external_id: ['id do contato', 'contact id'],
  contact_email: ['email do contato', 'email', 'e-mail'],
  contact_phone: ['telefone do contato', 'telefone', 'phone'],
  activity_external_id: ['id da atividade', 'activity id'],
  type: ['tipo', 'tipo de atividade', 'activity type'],
  direction: ['direcao', 'direção', 'direction'],
  occurred_at: ['data', 'data da atividade', 'activity date', 'date'],
  author: ['autor', 'usuario', 'usuário', 'responsavel'],
  summary: ['assunto', 'resumo', 'subject', 'titulo'],
  body: ['descricao', 'descrição', 'anotacao', 'anotação', 'notes', 'body'],
};

/**
 * A9 — dois níveis, ambos aplicados a cabeçalhos como **proteção adicional**; o
 * mecanismo principal é a classificação explícita no mapeamento.
 *
 * 1. Dado pessoal sensível (categorias especiais da LGPD, art. 5º, II): nunca mapeado.
 *    Coluna mapeada ou marcada → erro estrutural; coluna não mapeada → descartada.
 * 2. Informação comercial restrita (D13): só entra marcada como restrita; fica separada
 *    e não alimenta inferência, priorização nem prompts.
 */
export const SPECIAL_CATEGORY_TERMS = [
  'saude',
  'doenca',
  'doencas',
  'diagnostico',
  'cid',
  'medico',
  'medica',
  'medicamento',
  'medicamentos',
  'tratamento medico',
  'gestante',
  'gravidez',
  'prontuario',
  'religiao',
  'religioso',
  'religiosa',
  'crenca',
  'etnia',
  'raca',
  'cor da pele',
  'origem racial',
  'origem etnica',
  'orientacao sexual',
  'sexualidade',
  'vida sexual',
  'biometria',
  'biometrico',
  'genetica',
  'genetico',
  'dna',
  'sindicato',
  'sindical',
  'filiacao partidaria',
  'partido politico',
  'opiniao politica',
  'deficiencia',
  'pcd',
];
export const RESTRICTED_TERMS = [
  'reclamacao',
  'reclamacoes',
  'queixa',
  'procon',
  'disputa',
  'litigio',
  'processo judicial',
  'acao judicial',
  'cobranca',
  'inadimplencia',
  'inadimplente',
  'divida',
  'debito em atraso',
  'cancelamento por insatisfacao',
  'insatisfacao',
  'chargeback',
];

/** Palavra ou expressão inteira (evita falsos positivos como "cid" em "cidade"). */
function matchesTerm(header: string, terms: readonly string[]): boolean {
  const key = ` ${comparisonKey(header)} `;
  return terms.some((t) => key.includes(` ${comparisonKey(t)} `));
}
export const isSpecialCategoryHeader = (h: string) => matchesTerm(h, SPECIAL_CATEGORY_TERMS);
export const isRestrictedHeader = (h: string) => matchesTerm(h, RESTRICTED_TERMS);

/** Dicionários padrão de valores; o mapeamento pode ampliar (`valueMaps`). */
export const DEFAULT_VALUE_MAPS = {
  universe: {
    cliente: 'customer',
    customer: 'customer',
    lead: 'lead',
    prospect: 'lead',
    prospeccao: 'lead',
  },
  dealStatus: {
    aberto: 'open',
    'em aberto': 'open',
    open: 'open',
    'em andamento': 'open',
    ganho: 'won',
    ganha: 'won',
    won: 'won',
    vendido: 'won',
    perdido: 'lost',
    perdida: 'lost',
    lost: 'lost',
  },
  activityType: {
    ligacao: 'call',
    telefonema: 'call',
    call: 'call',
    email: 'email',
    'e mail': 'email',
    mensagem: 'message',
    whatsapp: 'message',
    sms: 'message',
    message: 'message',
    reuniao: 'meeting',
    meeting: 'meeting',
    visita: 'meeting',
    proposta: 'proposal',
    orcamento: 'proposal',
    proposal: 'proposal',
    nota: 'note',
    anotacao: 'note',
    note: 'note',
    observacao: 'note',
    'mudanca de etapa': 'stage_change',
    'stage change': 'stage_change',
    compra: 'purchase',
    venda: 'purchase',
    pedido: 'purchase',
    purchase: 'purchase',
  },
  direction: {
    entrada: 'inbound',
    recebida: 'inbound',
    recebido: 'inbound',
    inbound: 'inbound',
    saida: 'outbound',
    enviada: 'outbound',
    enviado: 'outbound',
    outbound: 'outbound',
  },
  purpose: {
    commercial_reactivation: 'commercial_reactivation',
    'reativacao comercial': 'commercial_reactivation',
    service_followup: 'service_followup',
    'acompanhamento de servico': 'service_followup',
  },
  legalBasis: {
    consent: 'consent',
    consentimento: 'consent',
    legitimate_interest: 'legitimate_interest',
    'legitimo interesse': 'legitimate_interest',
    contract: 'contract',
    contrato: 'contract',
    'execucao de contrato': 'contract',
  },
} as const;
