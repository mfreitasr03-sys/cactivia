import { defineConfig, devices } from '@playwright/test';

// Telas de ponta a ponta: servidor Next (next start) + Supabase local, no workflow
// "Supabase local". Sem chave de serviço: usuários entram pelos fluxos reais.
//
// F4 — celular + computador, dois temas, fluxos do produto:
// - `desktop`: cenários seriais existentes (telas.spec.ts), que criam a conta
//   sintética do dono, a organização e a lista de reativação.
// - `desktop-fluxos` e `mobile`: fluxos do produto (fluxos.spec.ts) entrando
//   com essa mesma conta sintética; dependem de `desktop` ter rodado antes
//   (a criação de organização só é liberada para o e-mail do servidor de
//   teste, então cada projeto não cria a própria organização).
//
// Limite de emulação, declarado: `mobile` usa o descritor Pixel 7 do
// Playwright — viewport, user-agent, toque e isMobile em Chromium. Não é um
// aparelho real, não é Safari/iOS e não prova comportamento por modelo de
// celular. Um projeto iPhone usaria WebKit, que o workflow atual não instala
// (só Chromium); incluí-lo exige mudar .github/workflows/, fora desta fatia.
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
  projects: [
    {
      name: 'desktop',
      testMatch: /telas\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'desktop-fluxos',
      testMatch: /fluxos\.spec\.ts/,
      dependencies: ['desktop'],
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'mobile',
      testMatch: /fluxos\.spec\.ts/,
      dependencies: ['desktop'],
      use: { ...devices['Pixel 7'] },
    },
  ],
});
