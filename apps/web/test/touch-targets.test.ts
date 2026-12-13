import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Alvos de toque e anti-zoom (celular):
 * - botões/campos compartilhados com altura mínima de 48px (`min-h-12`,
 *   mistura v2);
 * - campos com fonte de pelo menos 16px (`text-base`), senão o Safari do
 *   iOS amplia a página ao focar;
 * - rótulo da navegação inferior sem truncar: em 320px com 5 itens sobram
 *   64px por item, e "Importações" precisa caber inteiro.
 */
const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('alvos de toque e fonte dos campos', () => {
  it('botão compartilhado: pílula de 48px de altura mínima e fonte de 16px', () => {
    const classes = read('../components/ui/button.tsx');
    expect(classes).toContain('min-h-12');
    expect(classes).toContain('rounded-full');
    expect(classes).toContain('text-base');
    expect(classes).not.toMatch(/\bh-10\b/);
    expect(classes).not.toContain('0.95rem');
  });

  it('campo compartilhado (Input/Select): 48px e 16px', () => {
    const field = read('../components/ui/field.tsx');
    expect(field).toContain('min-h-12');
    expect(field).toContain('text-base');
    expect(field).not.toMatch(/\bh-10\b/);
    expect(field).not.toContain('0.95rem');
  });

  it('CSS global impede campo de texto abaixo de 16px (anti-zoom iOS)', () => {
    const css = read('../app/globals.css');
    expect(css).toMatch(/input:not\(\[type='checkbox'\]\)[\s\S]*?font-size: 1rem;/);
  });

  it('nenhum botão/campo compartilhado volta para 40px ou menos', () => {
    for (const file of [
      '../components/ui/button.tsx',
      '../components/ui/field.tsx',
      '../components/app/theme-selector.tsx',
      '../components/auth/invite-flow.tsx',
    ]) {
      const source = read(file);
      expect(source, file).not.toMatch(/\b(?:min-)?h-(?:9|10|11)\b/);
    }
  });

  it('inputs crus de busca/nome declaram text-base', () => {
    const search = read('../app/o/[orgId]/reativacao/[listId]/page.tsx');
    expect(search).toMatch(/type="search"[\s\S]*?text-base/);
    const recovery = read('../components/app/recovery-actions.tsx');
    expect(recovery).toMatch(/placeholder="Ex\.: Leads parados[\s\S]*?text-base/);
  });

  it('navegação inferior: rótulo inteiro, sem truncate, cabendo em 320px', () => {
    const shell = read('../components/app/app-shell.tsx');
    expect(shell).not.toContain('max-w-full truncate');
    expect(shell).toContain('whitespace-nowrap');
    // 5 itens em 320px = 64px/item. Medido na Schibsted Grotesk semibold:
    // "Importações" tinha 67,4px a 10,88px (truncava) e tem ~59,7px a
    // 10px com tracking -0.02em, sem padding horizontal — cabe inteiro.
    expect(shell).toContain('text-[0.625rem]');
    expect(shell).toContain('min-h-14');
    // Item ativo em pílula pastel da categoria pronto (v2), nas duas
    // navegações; a pílula inferior não rouba largura do rótulo.
    expect(shell.match(/bg-cat-pronto-fundo text-cat-pronto-texto/g)).toHaveLength(2);
  });
});
