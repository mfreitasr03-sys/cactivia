import { createHash } from 'node:crypto';
import type { ContextProjection } from './types';

/** JSON canônico: chaves ordenadas recursivamente; arrays na ordem dada. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/**
 * Projeção em ordem determinística: mesma entrada lógica, qualquer ordem de
 * leitura, mesma projeção canônica (pré-condição do fingerprint e do pacote
 * bit a bit idêntico — D-6).
 */
export function sortProjection(p: ContextProjection): ContextProjection {
  const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return {
    contact: p.contact,
    company: p.company,
    deals: [...p.deals].map((d) => ({ ...d, productNames: [...d.productNames].sort() })).sort(byId),
    events: [...p.events].sort((a, b) =>
      a.occurredAt === b.occurredAt ? byId(a, b) : a.occurredAt < b.occurredAt ? -1 : 1,
    ),
    observations: [...p.observations].sort(byId),
  };
}

/**
 * Fingerprint da entrada (D-6): SHA-256 do JSON canônico de
 * `{ projecao, engineVersion, asOfDia }`. Granularidade de dia (UTC) para o
 * lote diário não gerar snapshot novo sem mudança de dado.
 */
export function contextFingerprint(
  projection: ContextProjection,
  engineVersion: string,
  asOf: Date,
): string {
  const asOfDay = asOf.toISOString().slice(0, 10);
  const canonical = canonicalJson({
    projection: sortProjection(projection),
    engineVersion,
    asOfDay,
  });
  return createHash('sha256').update(canonical).digest('hex');
}
