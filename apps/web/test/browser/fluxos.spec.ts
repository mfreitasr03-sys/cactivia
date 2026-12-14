import { expect, test, type Page } from '@playwright/test';

/**
 * F4 — fluxos do produto no computador e no celular emulado, nos dois temas.
 *
 * Roda nos projetos `desktop-fluxos` (Desktop Chrome) e `mobile` (descritor
 * Pixel 7: viewport/UA/toque em Chromium — não é aparelho real nem Safari).
 * Ambos dependem do projeto `desktop` (telas.spec.ts), que cria a conta
 * sintética do dono, a organização e a lista "Leads parados (teste)": a
 * criação de organização só é liberada para o e-mail do servidor de teste
 * (ORG_CREATION_ALLOWED_EMAILS), então aqui só entramos com essa conta.
 *
 * Nada real é enviado: o wizard de importação para antes de "Enviar e
 * declarar" (com prova de que nenhuma requisição de importação saiu) e a
 * tela de abordagem WhatsApp com candidato elegível fica fora — ela exige
 * importação processada pelo worker e keyring de supressão, que o job de
 * browser não tem; aqui só o corte é provado (candidato inexistente não
 * abre conversa nem oferece envio). Conversa/cadência/qualificação são
 * cobertas pelos testes de integração existentes.
 */

test.describe.configure({ mode: 'serial' });

const OWNER = process.env.E2E_UI_OWNER_EMAIL!;
// Mesma senha sintética do cadastro em telas.spec.ts (conta só do CI local).
const PASSWORD = 'senha-telas-segura-123';
const FAKE_UUID = '00000000-0000-4000-8000-000000000000';

/** Navegação visível neste tamanho de tela (lateral no computador, inferior no celular). */
const nav = (page: Page) => page.locator('nav[aria-label="Navegação"]:visible');
const navLink = (page: Page, name: string) => nav(page).getByRole('link', { name, exact: true });
/** Seletor de tema visível (compacto no cabeçalho do celular, completo na lateral). */
const themeGroup = (page: Page) => page.locator('[role="group"][aria-label="Tema"]:visible');

/** Entra com a conta sintética do dono e devolve o id da organização. */
async function login(page: Page): Promise<string> {
  await page.goto('/entrar');
  await page.getByLabel('E-mail').fill(OWNER);
  await page.getByLabel('Senha').fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(/\/(organizacoes|o\/[0-9a-f-]{36})$/);
  if (page.url().endsWith('/organizacoes')) {
    await page.locator('a[href^="/o/"]').first().click();
    await expect(page).toHaveURL(/\/o\/[0-9a-f-]{36}$/);
  }
  return page.url().split('/o/')[1]!;
}

/** Sem rolagem horizontal: a tela cabe na largura do aparelho emulado. */
async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
}

/**
 * Sessão compartilhada por projeto: entrar uma vez e reutilizar a página.
 * Além de rápido, respeita o rate limit real de login (10/e-mail/15 min em
 * apps/web/lib/rate-limit.ts) — um login por teste estouraria o limite no
 * segundo projeto e a suíte falharia pelo motivo certo.
 */
let page: Page;
let orgId: string;

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  orgId = await login(page);
});

test.afterAll(async () => {
  await page.context().close();
});

test('entrar, Início e navegação principal', async ({ browser }, testInfo) => {
  // Login pela interface em contexto novo (sem a sessão compartilhada).
  const page = await (await browser.newContext()).newPage();
  await login(page);
  await expect(
    page.getByRole('heading', { name: 'Sua próxima venda pode estar parada no seu CRM.' }),
  ).toBeVisible();
  await expectNoHorizontalOverflow(page);

  for (const item of ['Início', 'Reativação', 'Contatos', 'Importações', 'Conta']) {
    await expect(navLink(page, item)).toBeVisible();
  }
  // Membros fica fora da barra inferior do celular (continua na lateral).
  if (testInfo.project.name === 'mobile') {
    await expect(navLink(page, 'Membros')).toHaveCount(0);
  } else {
    await expect(navLink(page, 'Membros')).toBeVisible();
  }
  await expect(navLink(page, 'Início')).toHaveAttribute('aria-current', 'page');
  await page.context().close();
});

test('temas claro/escuro: seletor persiste, sem erro de hidratação', async () => {
  const hydrationErrors: string[] = [];
  page.on('console', (msg) => {
    if (/hydrat/i.test(msg.text())) hydrationErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    if (/hydrat/i.test(err.message)) hydrationErrors.push(err.message);
  });

  await page.goto(`/o/${orgId}`);
  const html = page.locator('html');
  const claro = themeGroup(page).getByRole('button', { name: 'Claro' });
  const escuro = themeGroup(page).getByRole('button', { name: 'Escuro' });

  await escuro.click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(escuro).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => localStorage.getItem('cactivia-tema'))).toBe('dark');

  // Recarregar mantém o escuro (script anti-flash + seletor reconciliado).
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(themeGroup(page).getByRole('button', { name: 'Escuro' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await themeGroup(page).getByRole('button', { name: 'Claro' }).click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(claro).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(themeGroup(page).getByRole('button', { name: 'Claro' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  expect(hydrationErrors).toEqual([]);
});

test('tema da primeira visita segue o sistema (claro e escuro)', async ({ browser }) => {
  for (const [colorScheme, expected] of [
    ['dark', 'dark'],
    ['light', 'light'],
  ] as const) {
    const ctx = await browser.newContext({ colorScheme });
    const page = await ctx.newPage();
    await page.goto('/entrar');
    await expect(page.getByRole('heading', { name: 'Entrar' })).toBeVisible();
    // Sem preferência salva: quem marca é o script anti-flash do <head>.
    await expect(page.locator('html')).toHaveAttribute('data-theme', expected);
    expect(await page.evaluate(() => localStorage.getItem('cactivia-tema'))).toBeNull();
    await ctx.close();
  }
});

test('contatos: lista, busca sem resultado, limpar e detalhe inexistente', async () => {
  await page.goto(`/o/${orgId}`);
  await navLink(page, 'Contatos').click();
  await expect(page).toHaveURL(new RegExp(`/o/${orgId}/contatos$`));
  await expect(page.getByRole('heading', { name: 'Contatos' })).toBeVisible();
  await expect(page.getByText(/\d+ contato\(s\)/)).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.getByPlaceholder('Buscar por nome ou empresa').fill('zzz-sem-resultado');
  await page.getByRole('button', { name: 'Buscar', exact: true }).click();
  await expect(page).toHaveURL(/[?&]q=zzz-sem-resultado/);
  await expect(page.getByText(/Nenhum contato encontrado para/)).toBeVisible();

  await page.getByRole('link', { name: 'Limpar busca e filtro' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${orgId}/contatos$`));

  // Sem contato importado neste cenário, o detalhe real não existe para
  // abrir: o corte honesto é o estado "não encontrado" com volta à lista.
  await page.goto(`/o/${orgId}/contatos/${FAKE_UUID}`);
  await expect(page.getByText(/Contato não encontrado nesta organização/)).toBeVisible();
  await page.getByRole('link', { name: 'Voltar para a lista' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${orgId}/contatos$`));
});

test('reativação: lista priorizada em rascunho e busca', async () => {
  await page.goto(`/o/${orgId}`);
  await navLink(page, 'Reativação').click();
  await expect(page).toHaveURL(new RegExp(`/o/${orgId}/reativacao$`));
  await expect(page.getByRole('heading', { name: 'Reativação' })).toBeVisible();

  await page
    .getByRole('link', { name: /Leads parados \(teste\)/ })
    .first()
    .click();
  await expect(page).toHaveURL(new RegExp(`/o/${orgId}/reativacao/[0-9a-f-]{36}$`));
  await expect(page.getByText(/Rascunho — nada é enviado a partir desta lista/)).toBeVisible();
  await expect(page.getByText(/\d+ contato\(s\):/)).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.getByLabel('Buscar por nome ou empresa').fill('zzz-sem-resultado');
  await page.getByRole('button', { name: 'Buscar', exact: true }).click();
  await expect(page.getByText('Nenhum contato encontrado para essa busca.')).toBeVisible();
});

test('importação: wizard até a declaração, sem enviar nada', async () => {
  await page.goto(`/o/${orgId}`);
  const importPosts: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/imports')) importPosts.push(req.url());
  });

  await navLink(page, 'Importações').click();
  await expect(page).toHaveURL(new RegExp(`/o/${orgId}/importacoes$`));
  await page.getByRole('button', { name: 'Nova importação' }).click();
  await expect(page.getByText('Passo 1 de 4 · Arquivo')).toBeVisible();

  await page.getByLabel('Arquivo CSV').setInputFiles({
    name: 'contatos-sinteticos.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('nome,email\nPessoa Sintetica,sintetica@retorna.test\n'),
  });
  await expect(page.getByText('contatos-sinteticos.csv')).toBeVisible();
  await page.getByRole('button', { name: 'Continuar' }).click();

  await expect(page.getByText('Passo 2 de 4 · Colunas')).toBeVisible();
  await expect(page.getByLabel('Classificação de nome')).toHaveValue('standard');
  await expect(page.getByLabel('Campo de nome')).toHaveValue('full_name');
  await expect(page.getByLabel('Campo de email')).toHaveValue('email');
  await expectNoHorizontalOverflow(page);
  await page.getByRole('button', { name: 'Continuar' }).click();

  await expect(page.getByText('Passo 3 de 4 · Declaração')).toBeVisible();
  // Para aqui: enviar declararia e subiria o arquivo. Sem confirmação, o
  // botão fica desabilitado — e nenhuma requisição de importação saiu.
  await expect(page.getByRole('button', { name: 'Enviar e declarar' })).toBeDisabled();
  expect(importPosts).toEqual([]);

  await page.getByRole('button', { name: 'Cancelar' }).click();
  await expect(page.getByRole('button', { name: 'Nova importação' })).toBeVisible();
  expect(importPosts).toEqual([]);
});

test('abordagem WhatsApp: candidato inexistente não abre conversa nem envio', async () => {
  await page.goto(`/o/${orgId}`);
  await navLink(page, 'Reativação').click();
  await page
    .getByRole('link', { name: /Leads parados \(teste\)/ })
    .first()
    .click();
  await expect(page).toHaveURL(new RegExp(`/o/${orgId}/reativacao/[0-9a-f-]{36}$`));
  const listId = page.url().split('/reativacao/')[1]!;

  // Corte declarado: candidato elegível exige base importada e processada
  // (worker + keyring), fora deste job. O que dá para provar aqui é que sem
  // candidato válido não há conversa, cadência nem botão de envio.
  await page.goto(`/o/${orgId}/reativacao/${listId}/${FAKE_UUID}`);
  await expect(page.getByRole('heading', { name: 'Página não encontrada' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Enviar pelo WhatsApp/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Registrar tentativa/ })).toHaveCount(0);
});

test('conta e MFA: tela de verificação em duas etapas sem ativar', async () => {
  await page.goto(`/o/${orgId}`);
  await navLink(page, 'Conta').click();
  await expect(page).toHaveURL(/\/conta$/);
  await expect(page.getByRole('heading', { name: 'Sua conta' })).toBeVisible();
  await expect(page.locator('main').getByText(OWNER)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Verificação em duas etapas' })).toBeVisible();
  // Só a tela: ativar MFA mudaria a conta sintética compartilhada dos
  // projetos seguintes (login passaria a exigir código).
  await expect(
    page.getByRole('button', { name: 'Ativar verificação em duas etapas' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sair' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
