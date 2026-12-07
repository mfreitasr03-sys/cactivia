/**
 * Chave de assinatura Ed25519 da exclusão D12 (PR 2.7c-1, fronteira única).
 *
 * Formato do ambiente:
 *   ERASURE_SIGNING_KEY_ID="k1"
 *   ERASURE_SIGNING_PRIVATE_KEY="<base64 da semente de 32 bytes>"
 *
 * A chave PRIVADA vive exclusivamente na configuração do servidor — nunca
 * no banco, nunca em logs ou erros. O banco guarda apenas as chaves
 * PÚBLICAS confiáveis (ops.erasure_signing_keys), verificadas por pgsodium
 * dentro de app.erase_contact(...). Sem as variáveis, o assinante é `null`
 * e a exclusão falha fechada. A semente tem exatamente 32 bytes (base64).
 */

export interface ErasureSigningKey {
  readonly keyId: string;
  readonly seed: Buffer;
}

export class ErasureSigningKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ErasureSigningKeyError';
  }
}

const KEY_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;

export function parseErasureSigningKey(
  keyIdRaw: string | undefined,
  privateRaw: string | undefined,
): ErasureSigningKey | null {
  if (keyIdRaw === undefined && privateRaw === undefined) return null;
  if (!keyIdRaw || !privateRaw) {
    throw new ErasureSigningKeyError(
      'ERASURE_SIGNING_KEY_ID e ERASURE_SIGNING_PRIVATE_KEY devem ser definidos juntos',
    );
  }
  if (!KEY_ID_RE.test(keyIdRaw)) {
    throw new ErasureSigningKeyError('ERASURE_SIGNING_KEY_ID inválido');
  }
  const seed = Buffer.from(privateRaw, 'base64');
  if (seed.length !== 32 || seed.toString('base64') !== privateRaw) {
    throw new ErasureSigningKeyError(
      'ERASURE_SIGNING_PRIVATE_KEY deve ser base64 de exatamente 32 bytes (semente Ed25519)',
    );
  }
  return { keyId: keyIdRaw, seed };
}
