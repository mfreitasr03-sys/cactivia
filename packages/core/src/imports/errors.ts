import { pgErrorCode } from '@retorna/db';

export type ImportErrorCode =
  | 'invalid_input'
  | 'forbidden'
  | 'job_not_found'
  | 'invalid_state'
  | 'part_too_large'
  | 'file_too_large'
  | 'part_conflict'
  | 'invalid_file'
  | 'declaration_version_not_approved'
  | 'concurrent_modification'
  | 'upload_quota_exceeded';

/** Erro de domínio das importações (PR 2.5b). Sem dados pessoais na mensagem. */
export class ImportError extends Error {
  constructor(public readonly code: ImportErrorCode) {
    super(`imports: ${code}`);
    this.name = 'ImportError';
  }
}

/** Deadlock do Postgres (40P01) vira conflito de concorrência repetível. */
export async function mapImportDbConflicts<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (pgErrorCode(e) === '40P01') throw new ImportError('concurrent_modification');
    throw e;
  }
}
