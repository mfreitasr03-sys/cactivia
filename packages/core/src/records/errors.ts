export type RecordsErrorCode = 'contact_not_found' | 'forbidden';

/** Erro de domínio da consulta de registros (PR 2.6c). Sem dados pessoais. */
export class RecordsError extends Error {
  constructor(public readonly code: RecordsErrorCode) {
    super(`records: ${code}`);
    this.name = 'RecordsError';
  }
}
