/**
 * Gera um par de chaves Ed25519 para a assinatura da exclusão D12.
 *
 * Uso: pnpm --filter @retorna/db exec tsx scripts/generate-erasure-key.ts [keyId]
 *
 * A chave PRIVADA vai para o cofre/ambiente do servidor
 * (ERASURE_SIGNING_PRIVATE_KEY) — nunca para o banco nem para o git.
 * A chave PÚBLICA é registrada no banco por provision-erasure-key.ts
 * (ops.erasure_signing_keys), onde fica legível apenas pelo dono das
 * funções de exclusão.
 */
import { generateKeyPairSync } from 'node:crypto';

const keyId = process.argv[2] ?? 'k1';
if (!/^[A-Za-z0-9._-]{1,32}$/.test(keyId)) {
  throw new Error('keyId inválido (use letras, dígitos, ponto, hífen ou sublinhado)');
}
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const seed = Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' })).subarray(-32);
const pub = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).subarray(-32);

console.info(`keyId: ${keyId}`);
console.info(`ERASURE_SIGNING_KEY_ID=${keyId}`);
console.info(`ERASURE_SIGNING_PRIVATE_KEY=${seed.toString('base64')}   # SOMENTE cofre/servidor`);
console.info(
  `ERASURE_SIGNING_PUBLIC_KEY=${pub.toString('base64')}    # para provision-erasure-key.ts`,
);
