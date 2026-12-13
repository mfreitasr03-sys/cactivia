import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SuppressionKeyring } from '@retorna/config';
import { normalizeEmail, normalizePhone } from '../ingestion';

/**
 * Identidade criptográfica de supressão (security.md §4.2, PR 2.7a).
 *
 * HMAC-SHA256(chave[versão], "suppression" | organization_id | tipo | valor
 * normalizado), campos unidos por '|' — inequívoco porque organization_id é
 * UUID, o tipo é 'email'|'phone' e os valores normalizados nunca contêm '|'
 * (e-mail validado por regex; telefone em E.164). O canal NÃO entra na
 * identidade: whatsapp e phone do mesmo número compartilham o identificador
 * (P1); e-mail e telefone são tipos separados.
 *
 * Normalização: reutiliza os normalizadores canônicos da ingestão, com UMA
 * divergência deliberada e documentada — na supressão, telefone sem código
 * de país explícito é RECUSADO. A ingestão assume Brasil (D7) e registra a
 * suposição; uma supressão não pode nascer de um número presumido.
 * E-mail: NFC, sem espaços nas pontas, minúsculas integrais (a mesma regra
 * do banco para contact_channels) — sem remover pontos nem aliases.
 */

export type SuppressionValueKind = 'email' | 'phone' | 'external_ref';

export class SuppressionError extends Error {
  constructor(
    public readonly code:
      | 'keys_unavailable'
      | 'invalid_value'
      | 'invalid_input'
      | 'forbidden'
      | 'entry_not_found'
      | 'invalid_state'
      | 'reauth_required',
  ) {
    super(`suppression: ${code}`);
    this.name = 'SuppressionError';
  }
}

export function requireKeyring(keyring: SuppressionKeyring | null): SuppressionKeyring {
  if (!keyring || keyring.versions.size === 0) throw new SuppressionError('keys_unavailable');
  return keyring;
}

export function normalizeSuppressionValue(kind: SuppressionValueKind, raw: string): string {
  if (kind === 'external_ref') {
    // Referência externa é opaca: a forma canônica é a persistida em
    // external_refs e comparada pela consolidação — sem dobra de caixa,
    // sem transformação (invariante B1 do contrato D12).
    if (raw.length === 0) throw new SuppressionError('invalid_value');
    return raw;
  }
  if (kind === 'email') {
    const r = normalizeEmail(raw);
    if (!r.ok) throw new SuppressionError('invalid_value');
    return r.value;
  }
  const r = normalizePhone(raw);
  if (!r.ok || r.assumedCountry) throw new SuppressionError('invalid_value');
  return r.value;
}

/** Canal de contato → tipo de identificador de supressão. */
export function valueKindForChannel(channel: string): SuppressionValueKind {
  return channel === 'email' ? 'email' : 'phone';
}

/**
 * HMAC de referência externa (D12/B1): domínio próprio
 * "suppression|<org>|external_ref|<data_source_id>|<len>:<external_id>",
 * com <len> = comprimento em BYTES UTF-8 do external_id — o prefixo de
 * comprimento torna a concatenação inequívoca mesmo quando o id contém
 * '|'. A origem (data_source_id, UUID) participa do domínio: o mesmo id
 * em origens diferentes produz HMACs diferentes, sem colisão lógica e
 * sem correlação entre origens. Nunca reutiliza o domínio email/phone.
 */
export function suppressionHmacExternalRef(
  keyring: SuppressionKeyring,
  organizationId: string,
  dataSourceId: string,
  externalId: string,
  version: string,
): Buffer {
  const key = keyring.versions.get(version);
  if (!key) throw new SuppressionError('keys_unavailable');
  const byteLen = Buffer.byteLength(externalId, 'utf8');
  return createHmac('sha256', key)
    .update(
      `suppression|${organizationId}|external_ref|${dataSourceId}|${byteLen}:${externalId}`,
      'utf8',
    )
    .digest();
}

/** HMACs de referência externa em todas as versões configuradas. */
export function suppressionHmacsExternalRefAllVersions(
  keyring: SuppressionKeyring,
  organizationId: string,
  dataSourceId: string,
  externalId: string,
): Buffer[] {
  return [...keyring.versions.keys()].map((v) =>
    suppressionHmacExternalRef(keyring, organizationId, dataSourceId, externalId, v),
  );
}

export function suppressionHmac(
  keyring: SuppressionKeyring,
  organizationId: string,
  kind: SuppressionValueKind,
  normalizedValue: string,
  version: string,
): Buffer {
  if (kind === 'external_ref') throw new SuppressionError('invalid_value');
  const key = keyring.versions.get(version);
  if (!key) throw new SuppressionError('keys_unavailable');
  return createHmac('sha256', key)
    .update(`suppression|${organizationId}|${kind}|${normalizedValue}`, 'utf8')
    .digest();
}

/** HMACs do mesmo valor em TODAS as versões configuradas (localizar entradas antigas). */
export function suppressionHmacsAllVersions(
  keyring: SuppressionKeyring,
  organizationId: string,
  kind: SuppressionValueKind,
  normalizedValue: string,
): { version: string; hmac: Buffer }[] {
  return [...keyring.versions.keys()].map((version) => ({
    version,
    hmac: suppressionHmac(keyring, organizationId, kind, normalizedValue, version),
  }));
}

export function hmacEquals(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
