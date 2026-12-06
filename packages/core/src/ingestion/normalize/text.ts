import { LIMITS } from '../limits';

/** Chave de comparação: sem acentos, minúsculas, espaços e pontuação colapsados. */
export function comparisonKey(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Nome de empresa normalizado (D4, A11): sem remover sufixos como "Ltda". */
export const normalizeCompanyName = comparisonKey;

export type TextResult = { ok: true; value: string | null } | { ok: false; code: string };

/** Texto de uma linha: NFC, espaços colapsados. Vazio → null. */
export function normalizeText(value: string | null, multiline = false): TextResult {
  if (value === null) return { ok: true, value: null };
  let v = value.normalize('NFC');
  v = multiline
    ? v
        .replace(/\r\n?/g, '\n')
        .replace(/[^\S\n]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .trim()
    : v.replace(/\s+/g, ' ').trim();
  if (v === '') return { ok: true, value: null };
  if (v.length > LIMITS.maxFieldChars) return { ok: false, code: 'field_too_long' };
  return { ok: true, value: v };
}
