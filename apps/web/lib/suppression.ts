import { parseSuppressionKeyring, type SuppressionKeyring } from '@retorna/config';
import { getEnv } from './env';

let cached: SuppressionKeyring | null | undefined;

/**
 * Keyring HMAC de supressão do processo web (PR 2.7a). Sem as variáveis de
 * ambiente, retorna null e o serviço falha fechado. As chaves nunca saem
 * deste módulo: não vão para respostas, logs ou auditoria.
 */
export function getSuppressionKeyring(): SuppressionKeyring | null {
  if (cached === undefined) {
    const env = getEnv();
    cached = parseSuppressionKeyring(
      env.SUPPRESSION_HMAC_KEYS,
      env.SUPPRESSION_HMAC_CURRENT_VERSION,
    );
  }
  return cached;
}

/** Somente testes: descarta o keyring em cache. */
export function resetSuppressionKeyringForTests() {
  cached = undefined;
}
