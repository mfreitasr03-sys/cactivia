/**
 * Versões aprovadas do texto da declaração do responsável pela importação
 * (docs/development/etapa-2.md §12.9). A declaração só pode ser registrada com
 * uma versão desta lista; o hash gravado é o da lista, nunca o do cliente.
 *
 * A lista oficial é alimentada exclusivamente por textos aprovados por
 * produto/jurídico. Enquanto não houver versão aplicável ao ambiente, nenhum
 * job pode ser declarado nem enfileirado (fail-closed por desenho): o fluxo
 * para na finalização.
 *
 * Escopos (`scope`):
 * - `official`: texto aprovado para uso real; vale em todos os ambientes.
 * - `demo`: texto aprovado somente para demonstração com dados sintéticos;
 *   vale em `staging` (e `local`/`test`, para ensaio) e é excluído em
 *   `production` e em ambiente desconhecido — subir o mesmo código para
 *   produção não habilita a declaração de demonstração lá.
 * - `test`: versão exclusiva de teste automatizado e desenvolvimento local.
 */
export interface DeclarationTextVersion {
  version: string;
  sha256: string;
  scope: 'official' | 'demo' | 'test';
}

/**
 * Texto integral da declaração de demonstração `demo-v1`, aprovado por Marlon
 * em 2026-12-12 para o staging de demo. O sha256 registrado é o deste texto
 * exato em UTF-8, sem quebra de linha final — qualquer pessoa pode conferir.
 * NÃO é texto jurídico para base real: vale somente para dados sintéticos de
 * demonstração; produção com dado real continua exigindo texto próprio
 * aprovado (PD-01).
 */
export const DEMO_DECLARATION_TEXT =
  'Declaro, como responsável por esta importação no ambiente de demonstração da CactivIA, que os dados importados são sintéticos, criados apenas para demonstração do produto, e não correspondem a pessoas reais. Confirmo as classificações de colunas feitas no mapeamento. Esta declaração vale somente para o ambiente de demonstração e não autoriza o tratamento de dados pessoais reais, que exige base legal e texto próprio aprovados.';

/**
 * Lista oficial (produto/jurídico). Hoje contém apenas a `demo-v1` (escopo
 * `demo`, dados sintéticos); nenhuma versão `official` para dado real foi
 * aprovada ainda.
 */
export const OFFICIAL_DECLARATION_TEXT_VERSIONS: readonly DeclarationTextVersion[] = [
  {
    version: 'demo-v1',
    sha256: '29f0aa33e621b6c0a9c3eb50b7d750e6195b0c8b5de66d1ac0ed8aa1ae486d67',
    scope: 'demo',
  },
];

/**
 * Versão exclusiva de teste automatizado e desenvolvimento local. NÃO é um
 * texto jurídico, não declara nada e jamais entra em staging/produção.
 */
export const TEST_DECLARATION_TEXT_VERSION: DeclarationTextVersion = {
  version: 'test-v0',
  sha256: 'e68b98c15e258a70e9ba1daa9cfbbfe418c0e34331a2f51d4967889564e62df3',
  scope: 'test',
};

/**
 * Resolve as versões aceitas por ambiente. Fail-closed:
 * - `production` e ambiente desconhecido: somente escopo `official`;
 * - `staging`: `official` + `demo` (demonstração com dados sintéticos);
 * - `local` e `test`: `official` + `demo` + a versão de teste.
 */
export function resolveDeclarationTextVersions(appEnv: string): readonly DeclarationTextVersion[] {
  if (appEnv === 'local' || appEnv === 'test') {
    return [
      ...OFFICIAL_DECLARATION_TEXT_VERSIONS.filter((v) => v.scope !== 'test'),
      TEST_DECLARATION_TEXT_VERSION,
    ];
  }
  if (appEnv === 'staging') {
    return OFFICIAL_DECLARATION_TEXT_VERSIONS.filter(
      (v) => v.scope === 'official' || v.scope === 'demo',
    );
  }
  return OFFICIAL_DECLARATION_TEXT_VERSIONS.filter((v) => v.scope === 'official');
}
