/**
 * Versões aprovadas do texto da declaração do responsável pela importação
 * (docs/development/etapa-2.md §12.9). A declaração só pode ser registrada com
 * uma versão desta lista; o hash gravado é o da lista, nunca o do cliente.
 *
 * A lista oficial é alimentada exclusivamente por textos aprovados por
 * produto/jurídico. Enquanto estiver vazia, nenhum job pode ser declarado nem
 * enfileirado (fail-closed por desenho): o fluxo para na finalização.
 */
export interface DeclarationTextVersion {
  version: string;
  sha256: string;
}

/** Lista oficial (produto/jurídico). Vazia até a primeira aprovação formal. */
export const OFFICIAL_DECLARATION_TEXT_VERSIONS: readonly DeclarationTextVersion[] = [];

/**
 * Versão exclusiva de teste automatizado e desenvolvimento local. NÃO é um
 * texto jurídico, não declara nada e jamais entra em staging/produção.
 */
export const TEST_DECLARATION_TEXT_VERSION: DeclarationTextVersion = {
  version: 'test-v0',
  sha256: 'e68b98c15e258a70e9ba1daa9cfbbfe418c0e34331a2f51d4967889564e62df3',
};

/**
 * Resolve as versões aceitas por ambiente. Fail-closed: somente `local` e
 * `test` enxergam a versão de teste; `staging` e `production` usam apenas a
 * lista oficial.
 */
export function resolveDeclarationTextVersions(appEnv: string): readonly DeclarationTextVersion[] {
  if (appEnv === 'local' || appEnv === 'test') {
    return [...OFFICIAL_DECLARATION_TEXT_VERSIONS, TEST_DECLARATION_TEXT_VERSION];
  }
  return OFFICIAL_DECLARATION_TEXT_VERSIONS;
}
