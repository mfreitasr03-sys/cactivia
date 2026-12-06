/** Limites aprovados (D3, A14). O limite de 20 MB do arquivo é aplicado no upload (PR 2.5). */
export const LIMITS = {
  maxFileBytes: 20 * 1024 * 1024,
  maxRows: 100_000,
  maxColumns: 200,
  maxFieldChars: 10_000,
  /** Registro CSV lógico (inclui quebras de linha dentro de aspas). */
  maxRecordBytes: 64 * 1024,
  /** Teto de memória do leitor; acima dele a leitura é interrompida. */
  hardRecordChars: 1024 * 1024,
  sniffChars: 64 * 1024,
  sniffRecords: 50,
  externalIdChars: 500,
} as const;
