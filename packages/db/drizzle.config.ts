import { defineConfig } from 'drizzle-kit';

// Migrações são a única fonte de verdade do schema (ADR-003). Aplicadas por scripts/migrate.ts
// com o papel retorna_migrator; nunca com superusuário.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './migrations',
  schemaFilter: ['app', 'ops'],
});
