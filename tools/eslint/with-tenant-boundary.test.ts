import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

// Usa a configuração real do repositório (eslint.config.mjs).
const eslint = new ESLint({ cwd: process.cwd() });
async function restricted(filePath: string, code: string) {
  const [res] = await eslint.lintText(code, { filePath });
  return res!.messages.filter((m) => m.ruleId === 'no-restricted-imports').length > 0;
}
const named = "import { withTenant } from '@retorna/db';\nexport const x = withTenant;\n";

describe('fronteira de withTenant (lint)', () => {
  it.each([
    'apps/web/app/api/x/route.ts',
    'packages/core/src/tenancy/x.ts',
    'packages/core/src/messaging/x.ts',
  ])('bloqueia import fora dos usos aprovados: %s', async (file) => {
    expect(await restricted(file, named)).toBe(true);
  });

  it('bloqueia também namespace import e reexportação', async () => {
    const file = 'apps/web/lib/x.ts';
    expect(
      await restricted(file, "import * as db from '@retorna/db';\nexport const y = db;\n"),
    ).toBe(true);
    expect(await restricted(file, "export { withTenant } from '@retorna/db';\n")).toBe(true);
  });

  it('serviços de tenancy: só os dois arquivos aprovados', async () => {
    expect(await restricted('packages/core/src/tenancy/organizations.ts', named)).toBe(false);
    expect(await restricted('packages/core/src/tenancy/invitations.ts', named)).toBe(false);
    expect(await restricted('packages/core/src/tenancy/members.ts', named)).toBe(true);
  });

  it.each(['apps/worker/src/jobs/x.ts', 'packages/db/src/x.ts', 'packages/db/test/x.ts'])(
    'permite nos usos aprovados: %s',
    async (file) => {
      expect(await restricted(file, named)).toBe(false);
    },
  );

  it('não restringe withMember/withUser na web', async () => {
    const code =
      "import { withMember, withUser } from '@retorna/db';\nexport const z = [withMember, withUser];\n";
    expect(await restricted('apps/web/lib/x.ts', code)).toBe(false);
  });
});
