import { describe, expect, it } from 'vitest';
import { homeGuidance, homeHeroState } from '../lib/home-ui';

describe('home-ui: orientação conforme o estado (resíduo demo)', () => {
  it('sem dados mostra os passos de começo', () => {
    expect(homeGuidance({ contactTotal: 0, listCount: 0, hasCalculatedList: false })).toContain(
      'Importe a base, confira o diagnóstico',
    );
  });

  it('com base e sem lista não manda importar de novo', () => {
    const text = homeGuidance({ contactTotal: 24, listCount: 0, hasCalculatedList: false });
    expect(text).toContain('Monte a lista de reativação');
    expect(text).not.toContain('Importe a base');
  });

  it('com lista calculada aponta o próximo passo real', () => {
    const text = homeGuidance({ contactTotal: 24, listCount: 1, hasCalculatedList: true });
    expect(text).toContain('está calculada');
    expect(text).toContain('Recalcule quando a base mudar');
  });
});

describe('home-ui: número-herói v2 só com dados reais', () => {
  it('com lista calculada o herói é quem pode ser abordado', () => {
    expect(homeHeroState({ contactTotal: 24, hasCalculatedList: true })).toBe('prontos');
  });

  it('com base e sem lista o herói é a base, sem prometer abordáveis', () => {
    expect(homeHeroState({ contactTotal: 24, hasCalculatedList: false })).toBe('sem-lista');
  });

  it('sem base o herói convida a importar', () => {
    expect(homeHeroState({ contactTotal: 0, hasCalculatedList: false })).toBe('vazio');
  });
});
