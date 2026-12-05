import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  clean: true,
  // Pacotes do workspace exportam TypeScript; entram no bundle.
  noExternal: [/^@retorna\//],
});
