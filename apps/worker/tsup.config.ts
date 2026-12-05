import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  clean: true,
  // Dependências externas ficam fora do bundle; pacotes do workspace (TypeScript) entram.
  skipNodeModulesBundle: true,
  noExternal: [/^@retorna\//],
});
