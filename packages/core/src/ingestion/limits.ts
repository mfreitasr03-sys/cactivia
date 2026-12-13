/** Limites aprovados (D3, A14). O limite de 20 MB do arquivo é aplicado no upload (PR 2.5). */
export const LIMITS = {
  maxFileBytes: 20 * 1024 * 1024,
  maxRows: 100_000,
  maxColumns: 200,
  maxFieldChars: 10_000,
  /**
   * A14: bytes UTF-8 do conteúdo decodificado do registro CSV lógico — soma dos campos
   * (inclusive quebras de linha dentro de aspas) + um byte por separador. Não conta
   * aspas nem a quebra de linha final. Excedido → erro da linha.
   */
  maxRecordBytes: 64 * 1024,
  /**
   * `max_record_size` do csv-parse 7: o leitor compara a soma dos campos já concluídos
   * (em caracteres) com o campo em leitura (em bytes UTF-8), sem separadores nem aspas.
   * É um corte de proteção contra registro patológico, acima do qual a leitura inteira
   * é interrompida — não é limite de bytes do arquivo nem garantia de memória.
   */
  parserMaxRecordSize: 1024 * 1024,
  sniffChars: 64 * 1024,
  sniffRecords: 50,
  externalIdChars: 500,
  /**
   * Quota de upload em andamento por organização (auditoria Pacote B): teto
   * de bytes guardados em jobs `uploading` e de jobs simultâneos — sem ela,
   * um membro enche o banco com uploads abandonados de 20 MiB cada.
   */
  maxUploadingBytesPerOrg: 100 * 1024 * 1024,
  maxUploadingJobsPerOrg: 10,
} as const;
