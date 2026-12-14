import {
  detectDelimiter,
  isSpecialCategoryHeader,
  suggestMapping,
  WHITELIST_FIELDS,
  type ColumnMap,
  type ImportKind,
} from '@retorna/core/ingestion';
import type { Category } from './ui/category';

/**
 * Tamanho de cada parte do upload: 4 MiB, o valor de
 * `schema.IMPORT_FILE_PART_MAX_BYTES` (@retorna/db). Duplicado como constante
 * porque este módulo roda no navegador e não pode importar o pacote do banco;
 * o servidor impõe o limite de verdade a cada parte recebida.
 */
export const PART_BYTES = 4 * 1024 * 1024;

/** Tamanhos das partes de um arquivo de `fileSize` bytes (a última pode ser menor). */
export function planParts(fileSize: number): number[] {
  if (!Number.isFinite(fileSize) || fileSize <= 0) return [];
  const parts: number[] = [];
  let remaining = fileSize;
  while (remaining > 0) {
    const size = Math.min(PART_BYTES, remaining);
    parts.push(size);
    remaining -= size;
  }
  return parts;
}

/**
 * Opções de campo do wizard: só a lista branca do tipo de arquivo.
 * Campo fora dela (negócio, valor, estágio, documento/segmento) nem é
 * oferecido para mapeamento — a coluna fica ignorada/descartada.
 */
export function wizardFieldOptions(kind: ImportKind): readonly string[] {
  return WHITELIST_FIELDS[kind];
}

const TERMINAL = new Set(['completed', 'failed', 'canceled']);

/** Estado terminal: o polling para aqui. */
export function isTerminalStatus(status: string): boolean {
  return TERMINAL.has(status);
}

const STATUS_LABELS: Record<string, string> = {
  uploading: 'Enviando',
  queued: 'Na fila',
  processing: 'Processando',
  completed: 'Concluída',
  failed: 'Falhou',
  canceled: 'Cancelada',
};

export function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

/** Categoria visual (cor + ícone) de cada status de importação, v2. */
const STATUS_CATEGORIES: Record<string, Category> = {
  uploading: 'aguardando',
  queued: 'aguardando',
  processing: 'recente',
  completed: 'pronto',
  failed: 'erro',
  canceled: 'aguardando',
};

export function statusCategory(status: string): Category {
  return STATUS_CATEGORIES[status] ?? 'aguardando';
}

/**
 * Lê os cabeçalhos da primeira linha do CSV (amostra do início do arquivo).
 * Usa o mesmo detector de delimitador da ingestão; aspas em cabeçalhos não
 * são tratadas aqui — o servidor valida o arquivo de verdade na finalização.
 */
export function parseHeaders(sample: string): string[] {
  const firstLine = sample.split(/\r?\n/, 1)[0] ?? '';
  if (!firstLine.trim()) return [];
  const delimiter = detectDelimiter(sample, false);
  return firstLine.split(delimiter).map((h) => h.trim());
}

export interface MappingDraft {
  /** coluna do arquivo → campo canônico (somente colunas `standard`) */
  fieldByHeader: Record<string, string>;
  /** coluna do arquivo → classificação escolhida */
  classByHeader: Record<string, 'standard' | 'restricted' | 'sensitive' | 'ignored'>;
}

/** Rascunho inicial do mapeamento a partir das sugestões da ingestão (A8). */
export function draftMapping(kind: ImportKind, headers: readonly string[]): MappingDraft {
  const suggestions = suggestMapping(kind, headers);
  const fieldByHeader: Record<string, string> = {};
  const classByHeader: MappingDraft['classByHeader'] = {};
  for (const h of headers) {
    const s = suggestions[h];
    if (s?.suggestedField) {
      fieldByHeader[h] = s.suggestedField;
      classByHeader[h] = 'standard';
    } else if (s?.alert === 'sensitive') {
      classByHeader[h] = 'sensitive';
    } else if (s?.alert === 'restricted') {
      // Lista branca: restrita é descartada na fronteira, não gravada.
      classByHeader[h] = 'ignored';
    } else {
      classByHeader[h] = 'ignored';
    }
  }
  return { fieldByHeader, classByHeader };
}

/** Monta o `columnMap` (versão 1) que a rota de declaração valida no servidor. */
export function buildColumnMap(headers: readonly string[], draft: MappingDraft): ColumnMap {
  const fields: Record<string, string> = {};
  const columns: Record<string, MappingDraft['classByHeader'][string]> = {};
  for (const h of headers) {
    const cls = draft.classByHeader[h] ?? 'ignored';
    columns[h] = cls;
    if (cls === 'standard') {
      const field = draft.fieldByHeader[h];
      if (field) fields[field] = h;
    }
  }
  return {
    version: 1,
    fields,
    columns,
    alertJustifications: {},
    options: { dateFormat: 'dmy', decimal: 'comma', valueMaps: {} },
  };
}

/**
 * Apresentação modelo conversa (F3): rótulos em linguagem simples para tipo,
 * estado, campo canônico e classificação de coluna. Código desconhecido é
 * exibido como veio — nunca inventar tradução.
 */

export const KIND_LABELS: Record<string, string> = {
  contacts: 'Contatos',
  activities: 'Atividades e histórico',
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

/** Tom visual do selo/ícone de estado; a cor vem dos tokens dos dois temas. */
export type StatusTone = 'sucesso' | 'erro' | 'aviso' | 'andamento' | 'neutro';

export function statusTone(status: string): StatusTone {
  switch (status) {
    case 'completed':
      return 'sucesso';
    case 'failed':
      return 'erro';
    case 'canceled':
      return 'aviso';
    case 'uploading':
    case 'queued':
    case 'processing':
      return 'andamento';
    default:
      return 'neutro';
  }
}

/**
 * Linha de resultado da lista: só afirma o que o job registrou. Concluída
 * mostra linhas consolidadas; falha nunca vira sucesso parcial; nos demais
 * estados, nenhum resultado é inventado (null).
 */
export function importResultSummary(job: {
  status: string;
  rowsImported: number | null;
  rowsTotal: number | null;
  rowCount: number | null;
}): string | null {
  if (job.status === 'completed' && job.rowsImported != null) {
    return `${job.rowsImported} de ${job.rowsTotal ?? job.rowCount ?? '—'} linha(s) consolidadas`;
  }
  if (job.status === 'failed') {
    return 'Falhou — nenhum resultado parcial vale como concluído';
  }
  return null;
}

/** Rótulos dos campos canônicos (catálogo da ingestão) em linguagem simples. */
export const FIELD_LABELS: Record<string, string> = {
  external_id: 'Identificador externo',
  full_name: 'Nome completo',
  first_name: 'Primeiro nome',
  email: 'E-mail',
  email_secondary: 'E-mail secundário',
  phone: 'Telefone',
  phone_secondary: 'Telefone secundário',
  whatsapp: 'WhatsApp',
  universe: 'Universo (cliente ou lead)',
  lifecycle_stage: 'Etapa do ciclo de vida',
  owner_name: 'Responsável',
  last_interaction_at: 'Última interação',
  updated_at: 'Atualizado em',
  company_external_id: 'Identificador externo da empresa',
  company_name: 'Nome da empresa',
  company_document: 'Documento da empresa (CNPJ)',
  company_segment: 'Segmento da empresa',
  deal_external_id: 'Identificador externo do negócio',
  deal_title: 'Título do negócio',
  deal_stage: 'Etapa do negócio',
  deal_status: 'Estado do negócio',
  deal_amount: 'Valor do negócio',
  deal_currency: 'Moeda do negócio',
  deal_products: 'Produtos do negócio',
  deal_loss_reason: 'Motivo de perda do negócio',
  deal_opened_at: 'Abertura do negócio',
  deal_closed_at: 'Fechamento do negócio',
  permission_purpose: 'Permissão: finalidade',
  permission_legal_basis: 'Permissão: base legal',
  permission_captured_at: 'Permissão: data de captura',
  permission_evidence: 'Permissão: evidência',
  contact_external_id: 'Identificador externo do contato',
  contact_email: 'E-mail do contato',
  contact_phone: 'Telefone do contato',
  activity_external_id: 'Identificador externo da atividade',
  type: 'Tipo de atividade',
  direction: 'Direção (recebida/enviada)',
  occurred_at: 'Data da atividade',
  author: 'Autor',
  summary: 'Resumo',
  body: 'Texto',
};

/** Rótulo do campo com o código técnico ao lado; desconhecido como veio. */
export function fieldLabel(field: string): string {
  const label = FIELD_LABELS[field];
  return label ? `${label} (${field})` : field;
}

export const CLASS_LABELS: Record<string, string> = {
  standard: 'Mapeada para um campo',
  restricted: 'Restrita (descartada na fronteira)',
  sensitive: 'Sensível (rejeita a importação)',
  ignored: 'Ignorar',
};

/**
 * Contadores do mapeamento derivados das entradas únicas do rascunho:
 * cabeçalho duplicado conta uma vez (o `columnMap` tem uma entrada só) e
 * coluna `standard` sem campo escolhido NÃO é mapeada — é pendente, porque
 * o servidor a rejeita (`standard_column_unmapped`).
 */
export function mappingCounts(
  headers: readonly string[],
  draft: MappingDraft,
): {
  standard: number;
  pendingStandard: number;
  pendingHeaders: string[];
  restricted: number;
  sensitive: number;
  ignored: number;
} {
  const counts = {
    standard: 0,
    pendingStandard: 0,
    pendingHeaders: [] as string[],
    restricted: 0,
    sensitive: 0,
    ignored: 0,
  };
  for (const h of new Set(headers)) {
    const cls = draft.classByHeader[h] ?? 'ignored';
    if (cls === 'standard') {
      if (draft.fieldByHeader[h]) counts.standard += 1;
      else {
        counts.pendingStandard += 1;
        counts.pendingHeaders.push(h);
      }
    } else {
      counts[cls] += 1;
    }
  }
  return counts;
}

/**
 * Colunas cujo cabeçalho dispara o alerta de dado sensível (B2), pelo mesmo
 * detector do servidor. Para essas, o servidor só aceita `ignored` COM
 * justificativa registrada — que esta tela ainda não coleta (resto da 2.6);
 * qualquer outra classificação também é recusada.
 */
export function sensitiveAlertHeaders(headers: readonly string[]): string[] {
  return [...new Set(headers)].filter(isSpecialCategoryHeader);
}

/** Explicação curta da classificação escolhida, para o cartão da coluna. */
export function classHint(cls: string, opts?: { sensitiveAlert?: boolean }): string | null {
  if (opts?.sensitiveAlert) {
    return cls === 'ignored'
      ? 'Alerta de dado sensível: ignorar esta coluna exige uma justificativa registrada, que esta tela ainda não coleta. Para importar agora, retire esta coluna do arquivo.'
      : 'Alerta de dado sensível: o servidor recusa esta coluna nesta classificação. Ele só aceita ignorá-la com justificativa registrada, que esta tela ainda não coleta — para importar agora, retire esta coluna do arquivo.';
  }
  switch (cls) {
    case 'restricted':
      return 'Fica restrita ao uso interno e nunca vira canal de contato.';
    case 'sensitive':
      return 'Dado sensível: o servidor rejeita a importação com esta coluna assim.';
    case 'ignored':
      return 'Esta coluna não é importada.';
    default:
      return null;
  }
}

/** Passos do wizard para o indicador de progresso (apresentação). */
export const WIZARD_STEPS = ['Arquivo', 'Colunas', 'Declaração', 'Envio'] as const;

export function wizardStep(phase: string): { current: number; total: number; label: string } {
  const index =
    phase === 'arquivo' ? 0 : phase === 'mapeamento' ? 1 : phase === 'declaracao' ? 2 : 3;
  return { current: index + 1, total: WIZARD_STEPS.length, label: WIZARD_STEPS[index]! };
}

/** Tamanho de arquivo legível; inválido vira "—". */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}
