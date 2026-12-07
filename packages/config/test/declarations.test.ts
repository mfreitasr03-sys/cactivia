import { describe, expect, it } from 'vitest';
import {
  OFFICIAL_DECLARATION_TEXT_VERSIONS,
  resolveDeclarationTextVersions,
  TEST_DECLARATION_TEXT_VERSION,
} from '../src/declarations';

describe('versões do texto da declaração (§12.9)', () => {
  it('a versão de teste nunca é habilitada em produção nem em staging (fail-closed)', () => {
    for (const env of ['production', 'staging']) {
      const versions = resolveDeclarationTextVersions(env);
      expect(versions).not.toContainEqual(TEST_DECLARATION_TEXT_VERSION);
      expect(versions).toEqual([...OFFICIAL_DECLARATION_TEXT_VERSIONS]);
    }
  });

  it('a versão de teste existe só em local/test, somada à lista oficial', () => {
    for (const env of ['local', 'test']) {
      const versions = resolveDeclarationTextVersions(env);
      expect(versions).toContainEqual(TEST_DECLARATION_TEXT_VERSION);
    }
  });

  it('ambiente desconhecido é fail-closed (só a lista oficial)', () => {
    expect(resolveDeclarationTextVersions('qualquer-outro')).toEqual([
      ...OFFICIAL_DECLARATION_TEXT_VERSIONS,
    ]);
  });
});
