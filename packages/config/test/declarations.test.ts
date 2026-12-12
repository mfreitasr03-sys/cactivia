import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEMO_DECLARATION_TEXT,
  OFFICIAL_DECLARATION_TEXT_VERSIONS,
  resolveDeclarationTextVersions,
  TEST_DECLARATION_TEXT_VERSION,
} from '../src/declarations';

const demoV1 = OFFICIAL_DECLARATION_TEXT_VERSIONS.find((v) => v.version === 'demo-v1');

describe('versões do texto da declaração (§12.9)', () => {
  it('a versão de teste nunca é habilitada em produção nem em staging (fail-closed)', () => {
    for (const env of ['production', 'staging']) {
      const versions = resolveDeclarationTextVersions(env);
      expect(versions).not.toContainEqual(TEST_DECLARATION_TEXT_VERSION);
    }
  });

  it('a versão de teste existe só em local/test', () => {
    for (const env of ['local', 'test']) {
      const versions = resolveDeclarationTextVersions(env);
      expect(versions).toContainEqual(TEST_DECLARATION_TEXT_VERSION);
    }
  });

  it('staging enxerga a demo-v1 (demonstração com dados sintéticos)', () => {
    expect(demoV1).toBeDefined();
    expect(demoV1?.scope).toBe('demo');
    expect(resolveDeclarationTextVersions('staging')).toContainEqual(demoV1);
  });

  it('production não enxerga a demo-v1: subir o mesmo código não habilita a demo lá', () => {
    const versions = resolveDeclarationTextVersions('production');
    expect(versions.map((v) => v.version)).not.toContain('demo-v1');
    expect(versions.every((v) => v.scope === 'official')).toBe(true);
  });

  it('ambiente desconhecido é fail-closed (só escopo official, sem demo nem teste)', () => {
    const versions = resolveDeclarationTextVersions('qualquer-outro');
    expect(versions.every((v) => v.scope === 'official')).toBe(true);
    expect(versions.map((v) => v.version)).not.toContain('demo-v1');
    expect(versions).not.toContainEqual(TEST_DECLARATION_TEXT_VERSION);
  });

  it('o sha256 da demo-v1 confere com o texto integral registrado (UTF-8, sem quebra final)', () => {
    const hash = createHash('sha256').update(DEMO_DECLARATION_TEXT, 'utf8').digest('hex');
    expect(hash).toBe(demoV1?.sha256);
    expect(hash).toBe('29f0aa33e621b6c0a9c3eb50b7d750e6195b0c8b5de66d1ac0ed8aa1ae486d67');
  });
});
