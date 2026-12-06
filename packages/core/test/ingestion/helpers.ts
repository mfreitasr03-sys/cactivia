import type { ByteSource } from '../../src/ingestion';

/** Fonte relida a cada chamada, em pedaços pequenos (testa cortes no meio de caracteres). */
export function source(buf: Uint8Array, chunk = 7): ByteSource {
  return async function* () {
    for (let i = 0; i < buf.length; i += chunk) yield buf.subarray(i, i + chunk);
  };
}
export const utf8 = (s: string) => Buffer.from(s, 'utf8');
export const utf8Bom = (s: string) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8(s)]);
/** ISO-8859-1 cobre os acentos do português e coincide com Windows-1252 nessa faixa. */
export const latin1 = (s: string) => Buffer.from(s, 'latin1');
export const utf16le = (s: string) =>
  Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);

export async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

export const CTX = {
  kind: 'contacts' as const,
  dataSourceId: 'ds-1',
  importJobId: 'job-1',
  timeZone: 'America/Sao_Paulo',
};

/**
 * Classificação explícita para os testes: colunas mapeadas → `standard`; as demais
 * conforme `rest` (padrão `ignored`). Equivale ao que o usuário confirma na tela.
 */
export function classify(
  headers: string[],
  fields: Record<string, string>,
  rest: Record<string, 'restricted' | 'sensitive' | 'ignored'> = {},
) {
  const mapped = new Set(Object.values(fields));
  return Object.fromEntries(
    headers.map((h) => [h, mapped.has(h) ? 'standard' : (rest[h] ?? 'ignored')]),
  ) as Record<string, 'standard' | 'restricted' | 'sensitive' | 'ignored'>;
}
