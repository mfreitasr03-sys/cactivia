import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Guardas da correção de telas/latência (auditoria de telas, etapa 1):
 * navegação interna SPA com feedback, carregamento dentro da casca,
 * raiz resolvida no servidor, Início em uma consulta, manifest/ícones
 * e alvos de 48px. São testes de fonte de propósito: a regressão aqui
 * é alguém voltar a usar <a href>/<Link> comum ou min-h-11 numa tela.
 */
const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (relative: string) => readFileSync(join(webRoot, relative), 'utf8');

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(path);
    return entry.name.endsWith('.tsx') ? [path] : [];
  });
}

const uiFiles = [...tsxFiles(join(webRoot, 'app')), ...tsxFiles(join(webRoot, 'components'))];

describe('navegação interna: SPA com prefetch e feedback', () => {
  // Recuperação para `/` é a única exceção ao SPA: recarga total para
  // sair de estado quebrado do cliente (erro de segmento, convite
  // inválido, 404). Qualquer outro <a href> interno é regressão.
  const recoveryFiles = ['page-error.tsx', 'invite-flow.tsx', 'not-found.tsx'];

  it('nenhuma tela usa <a href> interno nem Link comum fora do PendingLink', () => {
    for (const file of uiFiles) {
      if (file.endsWith('pending-link.tsx')) continue;
      const source = readFileSync(file, 'utf8');
      const anchors = source.match(/<a\s[^>]*href="([^"]*)"/g) ?? [];
      for (const anchor of anchors) {
        const isRecovery = recoveryFiles.some((name) => file.endsWith(name));
        expect(isRecovery && anchor.includes('href="/"'), `${file}: ${anchor}`).toBe(true);
      }
      // next/link fora das exceções é regra ESLint (SLOP-06a).
    }
  });

  it('links de recuperação para / recarregam a página inteira', () => {
    for (const relative of [
      'components/app/page-error.tsx',
      'components/auth/invite-flow.tsx',
      'app/not-found.tsx',
    ]) {
      const source = read(relative);
      expect(source, relative).toMatch(/<a\s[^>]*href="\/"/);
      expect(source, relative).not.toContain('<PendingLink href="/"');
    }
  });

  it('PendingLink: prefetch automático (sem baixar RSC completo) e sinal textual', () => {
    const pending = read('components/app/pending-link.tsx');
    expect(pending).not.toContain('prefetch = true');
    expect(pending).toContain('prefetch={prefetch}');
    expect(pending).toContain('Carregando…');
    expect(pending).toContain('indicador-carregando');
    // Nenhum chamador força prefetch completo de rota/lista/organização:
    // prefetch={true} em JSX é regra ESLint (SLOP-06a); resta a forma de
    // atribuição/default, que a regra não cobre.
    for (const file of uiFiles) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/prefetch\s*=\s*true/);
    }
  });

  it('casca (lateral, inferior, marca, trocar de organização) usa PendingLink', () => {
    const shell = read('components/app/app-shell.tsx');
    expect(shell.match(/<PendingLink/g)?.length).toBeGreaterThanOrEqual(5);
    expect(shell).not.toMatch(/<a\s/);
  });

  it('movimento reduzido mantém sinal: giro lento + texto, não congela', () => {
    const css = read('app/globals.css');
    expect(css).toContain('.indicador-carregando');
    expect(css).toMatch(/prefers-reduced-motion[\s\S]*\.indicador-carregando/);
    const button = read('components/ui/button.tsx');
    expect(button).toContain('indicador-carregando');
    expect(button).toContain('sr-only">Carregando…');
  });
});

describe('carregamento e erro por segmento', () => {
  it('loading com esqueleto dentro da casca nas telas principais', () => {
    for (const segment of ['o/[orgId]', 'conta', 'organizacoes', 'entrar', 'cadastro', 'convite']) {
      const loading = read(`app/${segment}/loading.tsx`);
      expect(loading, segment).toContain('PageSkeleton');
    }
    const skeleton = read('components/app/page-skeleton.tsx');
    expect(skeleton).toContain('aria-busy="true"');
    expect(skeleton).toContain('safe-area-inset-bottom');
  });

  it('error boundary recuperável na raiz e nos segmentos', () => {
    for (const segment of ['', 'o/[orgId]/', 'conta/', 'organizacoes/']) {
      const error = read(`app/${segment}error.tsx`);
      expect(error, segment).toContain('PageError');
    }
    expect(read('components/app/page-error.tsx')).toContain('Tentar novamente');
  });
});

describe('raiz e Início sem cascata', () => {
  it('raiz resolve no servidor e preserva o convite da aba', () => {
    const root = read('app/page.tsx');
    expect(root).toContain('optionalSessionPage');
    expect(root).toContain('listMyOrganizations');
    expect(root).toContain('sessionStorage.getItem');
    expect(root).toContain("location.replace('/convite')");
    expect(root).not.toContain('/api/me');
  });

  it('Início usa uma consulta agregada, não quatro listas', () => {
    const page = read('app/o/[orgId]/page.tsx');
    expect(page).toContain('getOrgHomeSummary');
    for (const service of ['listMembers', 'listContacts', 'listImports', 'listRecoveryLists']) {
      expect(page).not.toContain(service);
    }
    const summary = read('lib/home-summary.ts');
    expect(summary.match(/withMember\(/g)).toHaveLength(1);
    expect(summary.match(/tx\.execute/g)).toHaveLength(1);
  });
});

describe('manifest, ícones e safe-area', () => {
  it('manifest, icon.svg e apple-icon existem e apontam para a marca', () => {
    const manifest = read('app/manifest.ts');
    expect(manifest).toContain("display: 'standalone'");
    expect(manifest).toContain("start_url: '/'");
    expect(manifest).toContain('/icon.svg');
    expect(existsSync(join(webRoot, 'app/icon.svg'))).toBe(true);
    expect(read('app/icon.svg')).toContain('#3ecf9f');
    expect(existsSync(join(webRoot, 'app/apple-icon.tsx'))).toBe(true);
  });

  it('layout: viewport-fit cover, theme-color por tema, zoom livre', () => {
    const layout = read('app/layout.tsx');
    expect(layout).toContain("viewportFit: 'cover'");
    expect(layout).toContain('themeColor');
    expect(layout).toContain('appleWebApp');
    expect(layout).not.toContain('maximumScale');
    expect(layout).not.toContain('userScalable');
  });
});

describe('alvos e contraste fora da fatia 1 do design', () => {
  it('nenhum alvo de 44px (min-h-11) resta nas telas', () => {
    for (const file of uiFiles) {
      expect(readFileSync(file, 'utf8'), file).not.toContain('min-h-11');
    }
  });

  it('placeholder sem opacidade que reprova contraste', () => {
    expect(read('components/ui/field.tsx')).toContain('placeholder:text-tinta-suave');
    expect(read('components/ui/field.tsx')).not.toContain('placeholder:text-tinta-suave/');
  });

  it('botão quebra rótulo longo em vez de vazar do card em 320px', () => {
    const button = read('components/ui/button.tsx');
    expect(button).not.toContain('whitespace-nowrap');
    expect(button).toContain('max-w-full');
    expect(button).toContain('text-center');
  });

  it('barra de registros aceitos usa petroleo, não menta sobre linha', () => {
    const home = read('components/app/org-home-view.tsx');
    expect(home).toContain('bg-petroleo');
    expect(home).not.toContain('rounded-full bg-acao');
  });
});
