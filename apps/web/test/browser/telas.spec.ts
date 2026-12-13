import { randomUUID } from 'node:crypto';
import { expect, test, type Browser as PwBrowser, type Page } from '@playwright/test';
import { BASE, Browser, tokenHashFromEmail } from '../e2e/support';

/**
 * Seis cenários das telas no navegador real. O dono da organização entra pelo
 * cadastro da interface (e-mail em ORG_CREATION_ALLOWED_EMAILS do servidor).
 */
test.describe.configure({ mode: 'serial' });

const OWNER = process.env.E2E_UI_OWNER_EMAIL!;
const PASSWORD = 'senha-telas-segura-123';
const INVITE_KEY = 'retorna.convite';
const uid = () => randomUUID().slice(0, 8);
const confirmUrl = (hash: string, type: 'signup' | 'magiclink' = 'signup') =>
  `${BASE}/auth/confirm?token_hash=${hash}&type=email&flow=${type}`;
/** Abre o link e toca no botão do intersticial (GET não autentica). */
async function openConfirm(page: Page, hash: string, type: 'signup' | 'magiclink' = 'signup') {
  await page.goto(confirmUrl(hash, type));
  await page.getByRole('button', { name: 'Confirmar e entrar' }).click();
}

let owner: Page;
let orgId: string;

async function signUpConfirmed(email: string) {
  const b = new Browser();
  const t0 = Date.now() - 1000;
  expect((await b.post('/auth/signup', { email, password: PASSWORD })).status).toBe(202);
  const hash = await tokenHashFromEmail(email, t0);
  expect((await b.confirm(hash, 'signup')).status).toBe(303);
}

async function newPage(browser: PwBrowser) {
  return (await browser.newContext()).newPage();
}

/** Dono gera um convite pela tela de membros e devolve o link (exibido uma vez). */
async function invite(email: string, roleLabel?: string) {
  await owner.goto(`/o/${orgId}/membros`);
  await owner.getByLabel('E-mail da pessoa').fill(email);
  if (roleLabel)
    await owner
      .getByRole('combobox', { name: /^Papel(?! de )/ })
      .selectOption({ label: roleLabel });
  await owner.getByRole('button', { name: 'Gerar link de convite' }).click();
  const link = await owner.getByLabel('Link do convite').inputValue();
  expect(new URL(link).search).toBe('');
  expect(new URL(link).hash).toMatch(/^#o=.+&t=.+/);
  return link;
}

const pending = (page: Page) => page.evaluate((k) => window.sessionStorage.getItem(k), INVITE_KEY);

async function acceptAndLand(page: Page) {
  await page.getByRole('button', { name: 'Aceitar convite' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${orgId}$`));
  expect(await pending(page)).toBeNull();
}

test('1. cadastro, confirmação na mesma aba e criação da organização', async ({ browser }) => {
  owner = await newPage(browser);
  await owner.goto('/cadastro');
  await owner.getByLabel('E-mail de trabalho').fill(OWNER);
  await owner.getByLabel('Senha').fill(PASSWORD);
  const t0 = Date.now() - 1000;
  await owner.getByRole('button', { name: 'Criar conta' }).click();
  await expect(owner.getByText('Enviamos um link de confirmação')).toBeVisible();

  await openConfirm(owner, await tokenHashFromEmail(OWNER, t0));
  await expect(owner).toHaveURL(/\/organizacoes$/);
  await owner.getByLabel('Nome da empresa').fill(`Comercial Teste ${uid()}`);
  await owner.getByRole('button', { name: 'Criar organização' }).click();
  await expect(owner).toHaveURL(/\/o\/[0-9a-f-]{36}$/);
  orgId = owner.url().split('/o/')[1]!;
});

test('2. convite sem sessão: link aberto em outra aba e retorno à aba original', async ({
  browser,
}) => {
  const email = `convidado-${uid()}@retorna.test`;
  const link = await invite(email);

  const ctx = await browser.newContext();
  const tab = await ctx.newPage();
  await tab.goto(link);
  await expect(tab).toHaveURL(/\/convite$/); // fragmento removido da barra
  expect(await pending(tab)).not.toBeNull();
  await tab.getByRole('tab', { name: 'Criar conta' }).click();
  await tab.getByLabel('E-mail de trabalho').fill(email);
  await tab.getByLabel('Senha').fill(PASSWORD);
  const t0 = Date.now() - 1000;
  await tab.getByRole('button', { name: 'Criar conta' }).click();
  const cont = tab.getByRole('button', { name: 'Já abri o link, continuar' });
  await expect(cont).toBeVisible();

  // Outra aba: sem convite no sessionStorage dela, a raiz leva à lista.
  const other = await ctx.newPage();
  await openConfirm(other, await tokenHashFromEmail(email, t0));
  await expect(other).toHaveURL(/\/organizacoes$/);

  await tab.bringToFront();
  await cont.click({ timeout: 3_000 }).catch(() => undefined); // foco já pode ter revalidado
  await expect(tab.getByText(`Você está entrando como ${email}`)).toBeVisible();
  await acceptAndLand(tab);
  await ctx.close();
});

let viewer: Page;
let viewerEmail: string;

test('3. magic link aberto na mesma aba: /auth/confirm → raiz → /convite', async ({ browser }) => {
  viewerEmail = `leitura-${uid()}@retorna.test`;
  const link = await invite(viewerEmail, 'Leitura');

  viewer = await newPage(browser);
  await viewer.goto(link);
  await viewer.getByLabel('E-mail').fill(viewerEmail);
  const t0 = Date.now() - 1000;
  await viewer.getByRole('button', { name: 'Entrar com link' }).click();
  await expect(viewer.getByRole('button', { name: 'Já abri o link, continuar' })).toBeVisible();

  await openConfirm(viewer, await tokenHashFromEmail(viewerEmail, t0), 'magiclink');
  await expect(viewer).toHaveURL(/\/convite$/);
  await acceptAndLand(viewer);
});

test('4. leitura só vê a lista; dono altera papel e remove', async ({ browser }) => {
  const target = `operador-${uid()}@retorna.test`;
  await signUpConfirmed(target);
  const link = await invite(target);
  const p = await newPage(browser);
  await p.goto(link);
  await p.getByLabel('E-mail').fill(target);
  await p.getByLabel('Senha').fill(PASSWORD);
  await p.getByRole('button', { name: 'Entrar', exact: true }).click();
  await acceptAndLand(p);
  await p.context().close();

  await viewer.goto(`/o/${orgId}/membros`);
  await expect(viewer.getByText(OWNER)).toBeVisible();
  await expect(viewer.getByText(target)).toBeVisible();
  await expect(viewer.getByRole('button', { name: 'Gerar link de convite' })).toHaveCount(0);
  await expect(viewer.getByRole('combobox', { name: /^Papel de / })).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: /^Remover / })).toHaveCount(0);

  await owner.goto(`/o/${orgId}/membros`);
  const role = owner.getByRole('combobox', { name: `Papel de ${target}` });
  await Promise.all([
    owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.ok()),
    role.selectOption({ label: 'Operador' }),
  ]);
  await owner.reload();
  await expect(owner.getByRole('combobox', { name: `Papel de ${target}` })).toHaveValue('operator');

  await owner.getByRole('button', { name: `Remover ${target}` }).click();
  await Promise.all([
    owner.waitForResponse((r) => r.request().method() === 'DELETE' && r.ok()),
    owner.getByRole('button', { name: 'Confirmar remoção' }).click(),
  ]);
  await expect(owner.getByText(target)).toHaveCount(0);
  await owner.reload();
  await expect(owner.getByText(target)).toHaveCount(0);
  await expect(owner.getByText(viewerEmail)).toBeVisible();
});

let invitee: Page;

test('5. e-mail diferente: "Trocar de conta" preserva o convite', async ({ browser }) => {
  const right = `certo-${uid()}@retorna.test`;
  const wrong = `errado-${uid()}@retorna.test`;
  await signUpConfirmed(right);
  await signUpConfirmed(wrong);
  const link = await invite(right);

  invitee = await newPage(browser);
  await invitee.goto(link);
  const login = async (email: string) => {
    await invitee.getByLabel('E-mail').fill(email);
    await invitee.getByLabel('Senha').fill(PASSWORD);
    await invitee.getByRole('button', { name: 'Entrar', exact: true }).click();
    await expect(invitee.getByText(`Você está entrando como ${email}`)).toBeVisible();
  };
  await login(wrong);
  await invitee.getByRole('button', { name: 'Aceitar convite' }).click();
  await expect(invitee.getByText(/outro e-mail/)).toBeVisible();
  expect(await pending(invitee)).not.toBeNull();

  await invitee.getByRole('button', { name: 'Trocar de conta' }).click();
  await expect(invitee.getByRole('tab', { name: 'Já tenho conta' })).toBeVisible();
  expect(await pending(invitee)).not.toBeNull();
  await login(right);
  await acceptAndLand(invitee);
});

test('6. sair limpa o convite pendente, bloqueia páginas e remove a sessão', async () => {
  const link = await invite(`pendente-${uid()}@retorna.test`);
  await invitee.goto(link);
  await expect(invitee.getByRole('button', { name: 'Aceitar convite' })).toBeVisible();
  expect(await pending(invitee)).not.toBeNull();

  await invitee.goto('/conta');
  await invitee.getByRole('button', { name: 'Sair' }).click();
  await expect(invitee).toHaveURL(/\/entrar$/);
  expect(await pending(invitee)).toBeNull();
  expect(await invitee.evaluate(() => document.cookie)).not.toMatch(/sb-/);
  const cookies = await invitee.context().cookies();
  expect(cookies.filter((c) => /^sb-.+-auth-token/.test(c.name))).toHaveLength(0);

  await invitee.goto(`/o/${orgId}`);
  await expect(invitee).toHaveURL(/\/entrar\?next=/);
  await invitee.goto('/organizacoes');
  await expect(invitee).toHaveURL(/\/entrar\?next=/);
});

test('7. reativação: criar lista em rascunho, montar e recalcular', async () => {
  await owner.goto(`/o/${orgId}`);
  await owner
    .getByRole('navigation', { name: 'Navegação' })
    .first()
    .getByRole('link', { name: 'Reativação', exact: true })
    .click();
  await expect(owner).toHaveURL(new RegExp(`/o/${orgId}/reativacao$`));
  await expect(owner.getByRole('heading', { name: 'Reativação' })).toBeVisible();
  await expect(owner.getByText('Nenhuma lista ainda.')).toBeVisible();

  await owner.getByRole('button', { name: 'Nova lista' }).click();
  await owner.getByLabel('Nome da lista').fill('Leads parados (teste)');
  await Promise.all([
    owner.waitForResponse(
      (r) => r.url().includes('/calculate') && r.request().method() === 'POST' && r.ok(),
    ),
    owner.getByRole('button', { name: 'Criar e montar a lista' }).click(),
  ]);
  await expect(owner).toHaveURL(new RegExp(`/o/${orgId}/reativacao/[0-9a-f-]{36}$`));
  await expect(owner.getByText(/Rascunho — nada é enviado a partir desta lista/)).toBeVisible();
  // Universo vazio neste cenário: estado vazio honesto, sem nota inventada.
  // (Elegível ordenado e bloqueado sem nota são provados na integração:
  // o servidor de browser do CI não recebe o keyring de supressão, e sem
  // ele a elegibilidade falha fechada como "não confirmado".)
  await expect(owner.getByText(/0 contato\(s\):/)).toBeVisible();

  await Promise.all([
    owner.waitForResponse(
      (r) => r.url().includes('/calculate') && r.request().method() === 'POST' && r.ok(),
    ),
    owner.getByRole('button', { name: 'Recalcular' }).click(),
  ]);
  await expect(owner.getByText(/Calculada em/)).toBeVisible();
});
