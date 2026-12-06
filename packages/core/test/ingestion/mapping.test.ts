import { describe, expect, it } from 'vitest';
import {
  IngestionError,
  isSpecialCategoryHeader,
  resolveMapping,
  suggestMapping,
} from '../../src/ingestion';

const H = ['ID', 'Nome', 'E-mail', 'Celular', 'Tipo', 'Cidade', 'Saúde', 'Reclamações', 'Obs'];
const base = { version: 1, fields: { external_id: 'ID', email: 'E-mail', universe: 'Tipo' } };
const err = (fn: () => unknown, code: string) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(IngestionError);
    expect((e as IngestionError).code).toBe(code);
    return;
  }
  throw new Error(`esperado ${code}`);
};

describe('validação do mapeamento', () => {
  it('válido: colunas não mapeadas são descartadas; categoria especial é listada à parte', () => {
    const m = resolveMapping('contacts', H, base);
    expect(m.unmappedColumns).toEqual(['Nome', 'Celular', 'Cidade', 'Reclamações', 'Obs']);
    expect(m.droppedSpecialColumns).toEqual(['Saúde']);
    expect(m.options).toMatchObject({ dateFormat: 'dmy', decimal: 'comma' });
  });

  it.each([
    [
      'campo desconhecido',
      { ...base, fields: { ...base.fields, salario: 'Obs' } },
      'unknown_field',
    ],
    [
      'coluna inexistente',
      { ...base, fields: { ...base.fields, full_name: 'Nome Completo' } },
      'missing_column',
    ],
    [
      'coluna em dois campos',
      { ...base, fields: { ...base.fields, full_name: 'ID' } },
      'column_mapped_twice',
    ],
    ['formato inválido', { version: 2, fields: {} }, 'invalid_mapping'],
    ['moeda padrão inválida', { ...base, options: { defaultCurrency: 'real' } }, 'invalid_mapping'],
    [
      'sem chave de identidade',
      { version: 1, fields: { universe: 'Tipo', full_name: 'Nome' } },
      'identity_unmapped',
    ],
    [
      'sem universo nem regra explícita',
      { version: 1, fields: { email: 'E-mail' } },
      'universe_unresolved',
    ],
  ])('%s → erro estrutural', (_n, map, code) => {
    err(() => resolveMapping('contacts', H, map), code);
  });

  it('atividades exigem chave do contato e data', () => {
    err(
      () => resolveMapping('activities', H, { version: 1, fields: { contact_email: 'E-mail' } }),
      'occurred_at_unmapped',
    );
    err(
      () => resolveMapping('activities', H, { version: 1, fields: { occurred_at: 'Obs' } }),
      'identity_unmapped',
    );
  });
});

describe('A9: dado pessoal sensível × informação comercial restrita', () => {
  it('categoria especial mapeada ou marcada → erro', () => {
    err(
      () =>
        resolveMapping('contacts', H, { ...base, fields: { ...base.fields, full_name: 'Saúde' } }),
      'special_category_column',
    );
    err(
      () => resolveMapping('contacts', H, { ...base, restricted: ['Saúde'] }),
      'special_category_column',
    );
  });
  it('coluna restrita só entra classificada como restrita', () => {
    err(
      () =>
        resolveMapping('contacts', H, {
          ...base,
          fields: { ...base.fields, full_name: 'Reclamações' },
        }),
      'restricted_column_unclassified',
    );
    expect(
      resolveMapping('contacts', H, { ...base, restricted: ['Reclamações'] }).restricted,
    ).toEqual(['Reclamações']);
  });
  it('a lista de cabeçalhos é proteção adicional: marcação explícita vale para qualquer coluna', () => {
    expect(resolveMapping('contacts', H, { ...base, restricted: ['Obs'] }).restricted).toEqual([
      'Obs',
    ]);
  });
  it('palavra inteira: "Cidade" não é "CID"; "Política de privacidade" não é opinião política', () => {
    expect(isSpecialCategoryHeader('Cidade')).toBe(false);
    expect(isSpecialCategoryHeader('CID')).toBe(true);
    expect(isSpecialCategoryHeader('Política de privacidade')).toBe(false);
    expect(isSpecialCategoryHeader('Religião')).toBe(true);
  });
});

describe('sugestão de mapeamento (A8)', () => {
  it('por sinônimos; não sugere colunas restritas nem de categoria especial', () => {
    expect(suggestMapping('contacts', H)).toEqual({
      external_id: 'ID',
      full_name: 'Nome',
      email: 'E-mail',
      whatsapp: 'Celular',
      universe: 'Tipo',
    });
  });
});
