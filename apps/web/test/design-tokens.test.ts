import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Tokens da mistura v2 (fatia 1): contraste de texto >= 4.5:1 nos dois
 * temas, categorias inclusas — critério de aceite da especificação
 * aprovada. Os valores são lidos do globals.css real: mudar um token
 * para uma cor que reprova quebra este teste, não a tela do cliente.
 */
const css = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');
const orgHome = readFileSync(
  new URL('../components/app/org-home-view.tsx', import.meta.url),
  'utf8',
);
const button = readFileSync(new URL('../components/ui/button.tsx', import.meta.url), 'utf8');

function tokensOf(blockStart: string): Map<string, string> {
  const start = css.indexOf(blockStart);
  expect(start, `bloco ${blockStart}`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf('\n}', start);
  const block = css.slice(start, end);
  const tokens = new Map<string, string>();
  for (const match of block.matchAll(/(--color-[a-z-]+):\s*(#[0-9a-f]{6});/gi)) {
    tokens.set(match[1]!, match[2]!.toLowerCase());
  }
  return tokens;
}

const light = tokensOf('@theme {');
const darkOverrides = tokensOf(":root[data-theme='dark'] {");
const dark = new Map([...light, ...darkOverrides]);

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((c) =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4),
  ) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Pares texto/fundo que a interface realmente usa. */
const PAIRS: Array<[string, string]> = [
  ['--color-tinta', '--color-papel'],
  ['--color-tinta', '--color-superficie'],
  ['--color-tinta-suave', '--color-papel'],
  ['--color-tinta-suave', '--color-superficie'],
  ['--color-petroleo', '--color-papel'],
  ['--color-petroleo', '--color-superficie'],
  ['--color-sobre-marca', '--color-petroleo-escuro'],
  ['--color-sobre-acao', '--color-acao'],
  ['--color-sobre-acento', '--color-petroleo'],
  ['--color-ambar', '--color-ambar-claro'],
  ['--color-erro', '--color-erro-claro'],
  ['--color-cat-alta-texto', '--color-cat-alta-fundo'],
  ['--color-cat-pronto-texto', '--color-cat-pronto-fundo'],
  ['--color-cat-recente-texto', '--color-cat-recente-fundo'],
  ['--color-cat-aguardando-texto', '--color-cat-aguardando-fundo'],
  ['--color-cat-erro-texto', '--color-cat-erro-fundo'],
  // Item ativo da navegação e chip pronto sobre a superfície do card.
  ['--color-cat-pronto-texto', '--color-superficie'],
];

/**
 * Indicador de foco (não textual): >= 3:1 contra o fundo adjacente.
 * O contorno padrão é petroleo sobre papel/superfície; dentro do hero
 * (.fundo-marca) vira sobre-marca contra o fundo de marca — petroleo
 * sobre o hero claro tinha só 1,71:1 — e o botão primário soma um
 * anel interno sobre-acao contra o menta de ação.
 */
const FOCUS_PAIRS: Array<[string, string]> = [
  ['--color-petroleo', '--color-papel'],
  ['--color-petroleo', '--color-superficie'],
  ['--color-sobre-marca', '--color-petroleo-escuro'],
  ['--color-sobre-acao', '--color-acao'],
];

describe('tokens v2: contraste >= 4.5:1 nos dois temas', () => {
  for (const [theme, tokens] of [
    ['claro', light],
    ['escuro', dark],
  ] as const) {
    it(`tema ${theme}: todos os pares texto/fundo passam`, () => {
      for (const [fg, bg] of PAIRS) {
        const fgHex = tokens.get(fg);
        const bgHex = tokens.get(bg);
        expect(fgHex, `${theme} ${fg}`).toBeDefined();
        expect(bgHex, `${theme} ${bg}`).toBeDefined();
        expect(contrast(fgHex!, bgHex!), `${theme}: ${fg} sobre ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  for (const [theme, tokens] of [
    ['claro', light],
    ['escuro', dark],
  ] as const) {
    it(`tema ${theme}: indicador de foco >= 3:1, hero e botão primário inclusos`, () => {
      for (const [fg, bg] of FOCUS_PAIRS) {
        const fgHex = tokens.get(fg);
        const bgHex = tokens.get(bg);
        expect(fgHex, `${theme} ${fg}`).toBeDefined();
        expect(bgHex, `${theme} ${bg}`).toBeDefined();
        expect(contrast(fgHex!, bgHex!), `${theme}: foco ${fg} sobre ${bg}`).toBeGreaterThanOrEqual(
          3,
        );
      }
    });
  }

  it('foco do hero e do primário ligados no CSS e nos componentes', () => {
    expect(css).toContain('.fundo-marca :focus-visible');
    expect(css).toContain('outline-color: var(--color-sobre-marca)');
    expect(css).toContain('.botao-primario:focus-visible');
    expect(css).toContain('box-shadow: 0 0 0 2px var(--color-sobre-acao)');
    expect(orgHome).toContain('fundo-marca');
    expect(button).toContain('botao-primario');
  });

  it('eyebrow e headline oficiais completos no Início', () => {
    expect(orgHome).toContain('Revenue Recovery Intelligence');
    expect(orgHome).toContain('Sua próxima venda pode estar parada no seu CRM.');
  });

  it('identidade preservada: menta oficial e fundos da especificação', () => {
    expect(light.get('--color-acao')).toBe('#3ecf9f');
    expect(dark.get('--color-acao')).toBe('#3ecf9f');
    expect(dark.get('--color-petroleo')).toBe('#3ecf9f');
    expect(light.get('--color-papel')).toBe('#f4f7f5');
    expect(dark.get('--color-papel')).toBe('#08130f');
    expect(light.get('--color-petroleo-escuro')).toBe('#0b543f');
    expect(dark.get('--color-petroleo-escuro')).toBe('#12302a');
  });

  it('forma v2: card 26px, tile 22px, campo 20px, pílula 999px', () => {
    expect(css).toContain('--radius-painel: 26px');
    expect(css).toContain('--radius-tile: 22px');
    expect(css).toContain('--radius-campo: 20px');
    expect(css).toContain('--radius-pilula: 999px');
  });
});
