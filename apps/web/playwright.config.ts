import { defineConfig, devices } from '@playwright/test';

// Telas de ponta a ponta: servidor Next (next start) + Supabase local, no workflow
// "Supabase local". Sem chave de serviço: usuários entram pelos fluxos reais.
export default defineConfig({
  testDir: './test/browser',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL,
    locale: 'pt-BR',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
