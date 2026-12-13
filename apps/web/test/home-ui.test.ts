import { describe, expect, it } from 'vitest';
import { homeGuidance } from '../lib/home-ui';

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
