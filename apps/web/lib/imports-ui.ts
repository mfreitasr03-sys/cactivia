import {
  detectDelimiter,
  suggestMapping,
  type ColumnMap,
  type ImportKind,
} from '@retorna/core/ingestion';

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
      classByHeader[h] = 'restricted';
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
