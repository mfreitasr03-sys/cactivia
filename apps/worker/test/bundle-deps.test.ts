import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Smoke do bundle do worker: o tsup embute os pacotes do workspace
 * (@retorna/*, via noExternal) mas deixa node_modules fora
 * (skipNodeModulesBundle). Logo, todo import "bare" que sobra no dist —
 * inclusive os que vêm do código embutido do @retorna/core, como
 * csv-parse e libphonenumber-js — precisa estar declarado nas
 * dependencies DESTE pacote: num deploy isolado do worker só elas são
 * instaladas, e resolução por hoist do workspace não existe.
 */

const workerDir = join(dirname(fileURLToPath(import.meta.url)), '..');

function bareSpecifiers(code: string): string[] {
  const found = new Set<string>();
  // Só imports de verdade (início de linha ou import() dinâmico): um
  // /from "..."/ solto casaria com texto dentro de strings do bundle
  // (SQL, mensagens), que não é dependência nenhuma.
  const re = /^\s*import\s+(?:[^"'\n]*?\sfrom\s*)?["']([^"']+)["']|import\(["']([^"']+)["']\)/gm;
  for (const match of code.matchAll(re)) {
    const spec = (match[1] ?? match[2])!;
    if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) continue;
    if (builtinModules.includes(spec)) continue;
    found.add(spec);
  }
  return [...found].sort();
}

function packageName(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

describe('bundle do worker (tsup)', () => {
  it('todo import externo do dist está declarado e resolve a partir do worker', () => {
    // Dentro de node_modules/.cache: gitignored e no mesmo disco do
    // workspace (o /tmp pode ser tmpfs pequeno e lotado).
    const cacheDir = join(workerDir, 'node_modules', '.cache');
    mkdirSync(cacheDir, { recursive: true });
    const outDir = mkdtempSync(join(cacheDir, 'worker-bundle-'));
    try {
      execFileSync(join(workerDir, 'node_modules', '.bin', 'tsup'), ['--out-dir', outDir], {
        cwd: workerDir,
        stdio: 'pipe',
      });
      const code = readFileSync(join(outDir, 'main.js'), 'utf8');
      const specs = bareSpecifiers(code);
      const pkg = JSON.parse(readFileSync(join(workerDir, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>;
      };

      // O código embutido do @retorna/core usa estes dois hoje; se um dia
      // deixar de usar, remover a dependência e esta asserção juntas.
      expect(specs.map(packageName)).toEqual(
        expect.arrayContaining(['csv-parse', 'libphonenumber-js']),
      );

      const undeclared = specs.filter((spec) => !(packageName(spec) in pkg.dependencies));
      expect(undeclared).toEqual([]);

      // Resolução a partir do package.json do worker: com o layout
      // isolado do pnpm, só dependência declarada resolve daqui — nada
      // de depender de hoist da raiz do workspace.
      const requireFromWorker = createRequire(join(workerDir, 'package.json'));
      for (const spec of specs) {
        expect(() => requireFromWorker.resolve(spec), spec).not.toThrow();
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 180_000);
});
