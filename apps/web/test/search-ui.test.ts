import { describe, expect, it } from 'vitest';
import { buildSearchHref } from '../lib/search-ui';

describe('buildSearchHref (busca com feedback)', () => {
  it('preserva q e o filtro oculto, na ordem do formulário', () => {
    expect(
      buildSearchHref('/o/org/contatos', [
        ['universe', 'lead'],
        ['q', 'Ana'],
      ]),
    ).toBe('/o/org/contatos?universe=lead&q=Ana');
    expect(
      buildSearchHref('/o/org/reativacao/lista', [
        ['filtro', 'eligible'],
        ['q', 'Patrícia'],
      ]),
    ).toBe('/o/org/reativacao/lista?filtro=eligible&q=Patr%C3%ADcia');
  });

  it('mantém q vazio como o GET nativo e escapa caracteres especiais', () => {
    expect(buildSearchHref('/o/org/contatos', [['q', '']])).toBe('/o/org/contatos?q=');
    expect(buildSearchHref('/o/org/contatos', [['q', 'a&b c']])).toBe('/o/org/contatos?q=a%26b+c');
  });

  it('sem campos, devolve só o destino', () => {
    expect(buildSearchHref('/o/org/contatos', [])).toBe('/o/org/contatos');
  });
});
