/**
 * Chaves HMAC de supressão (security.md §4.2, PR 2.7a).
 *
 * Formato do ambiente:
 *   SUPPRESSION_HMAC_KEYS="v1:<base64>,v2:<base64>"
 *   SUPPRESSION_HMAC_CURRENT_VERSION="v2"
 *
 * Cada chave tem exatamente 32 bytes (base64). Versões no formato `vN`, sem
 * duplicadas; a versão atual precisa existir no mapa. Sem as variáveis, o
 * keyring é `null` e TODO o serviço de supressão falha fechado — nenhum
 * valor padrão é criado, em nenhum ambiente. As chaves nunca aparecem em
 * erros: as mensagens citam só versões e motivos.
 */

export interface SuppressionKeyring {
  readonly currentVersion: string;
  readonly versions: ReadonlyMap<string, Buffer>;
}

export class SuppressionKeysError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SuppressionKeysError';
  }
}

const VERSION_RE = /^v[0-9]+$/;

export function parseSuppressionKeyring(
  keysRaw: string | undefined,
  currentRaw: string | undefined,
): SuppressionKeyring | null {
  if (keysRaw === undefined && currentRaw === undefined) return null;
  if (!keysRaw || !currentRaw) {
    throw new SuppressionKeysError(
      'SUPPRESSION_HMAC_KEYS e SUPPRESSION_HMAC_CURRENT_VERSION devem ser definidos juntos',
    );
  }
  const versions = new Map<string, Buffer>();
  for (const part of keysRaw.split(',')) {
    const [version, b64] = part.split(':').map((s) => s.trim());
    if (!version || !b64 || !VERSION_RE.test(version)) {
      throw new SuppressionKeysError(`versão de chave HMAC inválida: ${version ?? '(vazia)'}`);
    }
    if (versions.has(version)) {
      throw new SuppressionKeysError(`versão de chave HMAC duplicada: ${version}`);
    }
    const key = Buffer.from(b64, 'base64');
    if (key.length !== 32 || key.toString('base64') !== b64) {
      throw new SuppressionKeysError(
        `chave HMAC da versão ${version} deve ser base64 de exatamente 32 bytes`,
      );
    }
    versions.set(version, key);
  }
  if (!VERSION_RE.test(currentRaw) || !versions.has(currentRaw)) {
    throw new SuppressionKeysError(`versão atual de chave HMAC ausente no mapa: ${currentRaw}`);
  }
  return { currentVersion: currentRaw, versions };
}
