import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { parseErasureSigningKey, type ErasureSigningKey } from '@retorna/config';

/**
 * Assinatura Ed25519 da requisição de exclusão D12 (fronteira única,
 * migration 0019). O servidor assina o canônico da operação; o banco —
 * que guarda só as chaves PÚBLICAS — verifica com pgsodium dentro de
 * app.erase_contact(...). A chave privada nunca sai deste processo.
 *
 * Canônico: segmentos `<octetos>:<bytes-utf8>` concatenados, na ordem:
 * domínio, organização, contato, ator, motivo, requestRef (vazio quando
 * ausente), keyId da assinatura, versão HMAC de supressão, nº de tuplas e,
 * por tupla ordenada pelos próprios bytes codificados: tipo, origem
 * (dataSourceId ou vazio), valor normalizado, HMAC atual (hex minúsculo)
 * e a lista ordenada de HMACs de todas as versões (hex, separados por
 * vírgula). Prefixo de comprimento ⇒ análise única, sem injeção de
 * fronteiras; ordenação total ⇒ uma única forma por conjunto.
 */

export interface ErasureIdentityTuple {
  kind: 'email' | 'phone' | 'external_ref';
  /** dataSourceId para external_ref; '' nos demais. */
  origin: string;
  value: string;
  /** HMAC da versão corrente, hex minúsculo. */
  hmac: string;
  /** HMACs de TODAS as versões do keyring, hex minúsculo, ordenados. */
  allHmacs: string[];
}

function seg(s: string): string {
  return `${Buffer.byteLength(s, 'utf8')}:${s}`;
}

function tupleEncoded(t: ErasureIdentityTuple): string {
  return seg(t.kind) + seg(t.origin) + seg(t.value) + seg(t.hmac) + seg(t.allHmacs.join(','));
}

export function buildErasureCanonical(input: {
  organizationId: string;
  contactId: string;
  actorUserId: string;
  reasonCode: string;
  requestRef?: string;
  signingKeyId: string;
  suppressionVersion: string;
  tuples: ErasureIdentityTuple[];
}): Buffer {
  const sorted = [...input.tuples].sort((a, b) =>
    Buffer.compare(Buffer.from(tupleEncoded(a), 'utf8'), Buffer.from(tupleEncoded(b), 'utf8')),
  );
  const text =
    seg('retorna/erasure/v1') +
    seg(input.organizationId.toLowerCase()) +
    seg(input.contactId.toLowerCase()) +
    seg(input.actorUserId.toLowerCase()) +
    seg(input.reasonCode) +
    seg(input.requestRef ?? '') +
    seg(input.signingKeyId) +
    seg(input.suppressionVersion) +
    seg(String(sorted.length)) +
    sorted.map(tupleEncoded).join('');
  return Buffer.from(text, 'utf8');
}

/** Deriva o KeyObject Ed25519 a partir da semente de 32 bytes (PKCS8). */
export function privateKeyFromSeed(seed: Buffer): KeyObject {
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  return createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}

/** Chave pública bruta (32 bytes) correspondente à semente. */
export function publicKeyFromSeed(seed: Buffer): Buffer {
  const spki = createPublicKey(privateKeyFromSeed(seed)).export({ format: 'der', type: 'spki' });
  return Buffer.from(spki).subarray(-32);
}

export interface ErasureSigner {
  readonly keyId: string;
  sign(canonical: Buffer): Buffer;
}

let memo: { raw: string; signer: ErasureSigner | null } | null = null;

/**
 * Assinante a partir do ambiente do processo. Sem as variáveis → null
 * (a exclusão falha fechada). Erro de formato → exceção do parser.
 */
export function loadErasureSigner(env: NodeJS.ProcessEnv = process.env): ErasureSigner | null {
  const raw = `${env['ERASURE_SIGNING_KEY_ID'] ?? ''}|${env['ERASURE_SIGNING_PRIVATE_KEY'] ?? ''}`;
  if (memo && memo.raw === raw) return memo.signer;
  const parsed: ErasureSigningKey | null = parseErasureSigningKey(
    env['ERASURE_SIGNING_KEY_ID'],
    env['ERASURE_SIGNING_PRIVATE_KEY'],
  );
  const signer: ErasureSigner | null = parsed
    ? {
        keyId: parsed.keyId,
        sign: (canonical: Buffer) => sign(null, canonical, privateKeyFromSeed(parsed.seed)),
      }
    : null;
  memo = { raw, signer };
  return signer;
}
