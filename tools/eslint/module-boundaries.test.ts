import path from 'node:path';
import { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';
import plugin from './module-boundaries.js';

const linter = new Linter({ configType: 'flat' });
const config = [
  {
    files: ['**/*.ts'],
    languageOptions: { ecmaVersion: 'latest' as const, sourceType: 'module' as const },
    plugins: { retorna: plugin },
    rules: { 'retorna/module-boundaries': 'error' as const },
  },
];
const file = path.join(process.cwd(), 'packages/core/src/messaging/send.ts');
const lint = (code: string, filename = file) =>
  linter.verify(code, config, { filename }).map((m) => m.ruleId);

describe('retorna/module-boundaries', () => {
  it('bloqueia import interno de outro módulo', () => {
    expect(lint("import { x } from '../policy/send-gate';")).toEqual(['retorna/module-boundaries']);
    expect(lint("export * from '../policy/internal/rules.js';")).toEqual([
      'retorna/module-boundaries',
    ]);
  });

  it('permite a API pública de outro módulo', () => {
    expect(lint("import { x } from '../policy';")).toEqual([]);
    expect(lint("import { x } from '../policy/index.js';")).toEqual([]);
  });

  it('permite imports internos do próprio módulo e pacotes externos', () => {
    expect(lint("import { y } from './templates/select';")).toEqual([]);
    expect(lint("import { z } from 'zod';")).toEqual([]);
  });

  it('não se aplica fora de packages/core/src', () => {
    expect(
      lint("import { x } from '../policy/send-gate';", path.join(process.cwd(), 'apps/web/x.ts')),
    ).toEqual([]);
  });
});
