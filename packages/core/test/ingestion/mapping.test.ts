import { describe, expect, it } from 'vitest';
import {
  IngestionError,
  isSpecialCategoryHeader,
  resolveMapping,
  suggestMapping,
} from '../../src/ingestion';
import { classify } from './helpers';

const H = ['ID', 'Nome', 'E-mail', 'Celular', 'Tipo', 'Cidade', 'Saúde', 'Reclamações', 'Obs'];
const FIELDS = { external_id: 'ID', email: 'E-mail', universe: 'Tipo' };
const JUST = { Saúde: 'Coluna vazia na exportação do CRM; não será usada.' };
const base = () => ({
  version: 1,
  fields: { ...FIELDS },
  columns: classify(H, FIELDS, { Reclamações: 'restricted' }),
  alertJustifications: { ...JUST } as Record<string, string>,
});
const err = (fn: () => unknown, code: string, details?: object) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(IngestionError);
    expect((e as IngestionError).code).toBe(code);
    if (details) expect((e as IngestionError).details).toMatchObject(details);
    return;
  }
  throw new Error(`esperado ${code}`);
};
const with_ = (over: (m: ReturnType<typeof base>) => void) => {
  const m = base();
  over(m);
  return m;
};

describe('classificação explícita de todas as colunas (A9)', () => {
  it('válida: restritas, ignoradas e alertas resolvidos', () => {
    const m = resolveMapping('contacts', H, base());
    expect(m.restricted).toEqual([]);
    expect(m.discardedColumns).toEqual([
      { column: 'Reclamações', field: null, reason: 'restricted_outside_whitelist' },
    ]);
    expect(m.ignoredColumns).toEqual(['Nome', 'Celular', 'Cidade', 'Saúde', 'Reclamações', 'Obs']);
    expect(m.alerts).toEqual({ sensitive: ['Saúde'], restricted: ['Reclamações'] });
    expect(m.alertJustifications).toEqual(JUST);
  });

  it('coluna sem classificação → erro (nada é presumido)', () => {
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => delete m.columns['Obs']),
        ),
      'column_unclassified',
      {
        columns: ['Obs'],
      },
    );
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => (m.columns = {})),
        ),
      'column_unclassified',
    );
  });

  it('classificação de coluna inexistente → erro', () => {
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => (m.columns['Fantasma'] = 'ignored')),
        ),
      'unknown_column',
    );
  });

  it('`sensitive` rejeita a importação mesmo sem mapeamento', () => {
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => (m.columns['Obs'] = 'sensitive')),
        ),
      'sensitive_column_declared',
      {
        columns: ['Obs'],
      },
    );
  });

  it('`standard` exige campo canônico; campo só em coluna `standard`', () => {
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => (m.columns['Obs'] = 'standard')),
        ),
      'standard_column_unmapped',
    );
    for (const c of ['restricted', 'ignored'] as const) {
      err(
        () =>
          resolveMapping(
            'contacts',
            H,
            with_(
              (m) => (
                ((m.fields as Record<string, string>)['full_name'] = 'Nome'),
                (m.columns['Nome'] = c)
              ),
            ),
          ),
        'field_on_non_standard_column',
      );
    }
  });

  it('valor inválido de classificação → mapeamento inválido', () => {
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => ((m.columns as Record<string, string>)['Obs'] = 'comum')),
        ),
      'invalid_mapping',
    );
  });
});

describe('B2: alertas de cabeçalho sensível', () => {
  it('`ignored` exige justificativa', () => {
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => (m.alertJustifications = {})),
        ),
      'sensitive_alert_justification_required',
      {
        column: 'Saúde',
      },
    );
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => (m.alertJustifications = { Saúde: 'curta' })),
        ),
      'invalid_mapping',
    );
  });

  it('justificativa nunca converte a coluna em `standard` ou `restricted`', () => {
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => {
            (m.fields as Record<string, string>)['full_name'] = 'Saúde';
            m.columns['Saúde'] = 'standard';
          }),
        ),
      'sensitive_alert_not_ignored',
    );
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => (m.columns['Saúde'] = 'restricted')),
        ),
      'sensitive_alert_not_ignored',
    );
  });

  it('`sensitive` rejeita, com ou sem justificativa', () => {
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => (m.columns['Saúde'] = 'sensitive')),
        ),
      'sensitive_column_declared',
    );
  });

  it('justificativa em coluna sem alerta → erro', () => {
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => (m.alertJustifications['Obs'] = 'Não se aplica a esta coluna.')),
        ),
      'justification_without_alert',
    );
  });

  it('palavra inteira: "Cidade" não é "CID"; "Política de privacidade" não é opinião política', () => {
    expect(isSpecialCategoryHeader('Cidade')).toBe(false);
    expect(isSpecialCategoryHeader('CID')).toBe(true);
    expect(isSpecialCategoryHeader('Política de privacidade')).toBe(false);
    expect(isSpecialCategoryHeader('Religião')).toBe(true);
  });
});

describe('informação restrita (D13, regras anteriores)', () => {
  it('termo restrito não pode ser `standard`; `restricted` e `ignored` são aceitos', () => {
    err(
      () =>
        resolveMapping(
          'contacts',
          H,
          with_((m) => {
            (m.fields as Record<string, string>)['full_name'] = 'Reclamações';
            m.columns['Reclamações'] = 'standard';
          }),
        ),
      'restricted_column_unclassified',
    );
    expect(
      resolveMapping(
        'contacts',
        H,
        with_((m) => (m.columns['Reclamações'] = 'ignored')),
      ).restricted,
    ).toEqual([]);
  });
  it('coluna restrita é descartada na fronteira e relatada', () => {
    const m = resolveMapping(
      'contacts',
      H,
      with_((m) => (m.columns['Obs'] = 'restricted')),
    );
    expect(m.restricted).toEqual([]);
    expect(m.discardedColumns.map((d) => d.column)).toEqual(['Reclamações', 'Obs']);
    expect(m.ignoredColumns).toContain('Obs');
  });
});

describe('demais regras do mapeamento', () => {
  it.each([
    [
      'campo desconhecido',
      (m: ReturnType<typeof base>) => (
        ((m.fields as Record<string, string>)['salario'] = 'Obs'),
        (m.columns['Obs'] = 'standard')
      ),
      'unknown_field',
    ],
    [
      'coluna inexistente',
      (m: ReturnType<typeof base>) =>
        ((m.fields as Record<string, string>)['full_name'] = 'Nome Completo'),
      'missing_column',
    ],
    [
      'coluna em dois campos',
      (m: ReturnType<typeof base>) => ((m.fields as Record<string, string>)['full_name'] = 'ID'),
      'column_mapped_twice',
    ],
    [
      'formato inválido',
      (m: ReturnType<typeof base>) => ((m as { version: number }).version = 2),
      'invalid_mapping',
    ],
    [
      'moeda padrão inválida',
      (m: ReturnType<typeof base>) =>
        ((m as Record<string, unknown>)['options'] = { defaultCurrency: 'real' }),
      'invalid_mapping',
    ],
  ])('%s → erro estrutural', (_n, over, code) => {
    err(() => resolveMapping('contacts', H, with_(over)), code);
  });

  it('sem chave de identidade / sem universo → erro', () => {
    const f1 = { universe: 'Tipo', full_name: 'Nome' };
    err(
      () =>
        resolveMapping('contacts', H, {
          version: 1,
          fields: f1,
          columns: classify(H, f1),
          alertJustifications: JUST,
        }),
      'identity_unmapped',
    );
    const f2 = { email: 'E-mail' };
    err(
      () =>
        resolveMapping('contacts', H, {
          version: 1,
          fields: f2,
          columns: classify(H, f2),
          alertJustifications: JUST,
        }),
      'universe_unresolved',
    );
  });

  it('atividades exigem chave do contato e data', () => {
    const f1 = { contact_email: 'E-mail' };
    err(
      () =>
        resolveMapping('activities', H, {
          version: 1,
          fields: f1,
          columns: classify(H, f1),
          alertJustifications: JUST,
        }),
      'occurred_at_unmapped',
    );
    const f2 = { occurred_at: 'Obs' };
    err(
      () =>
        resolveMapping('activities', H, {
          version: 1,
          fields: f2,
          columns: classify(H, f2),
          alertJustifications: JUST,
        }),
      'identity_unmapped',
    );
  });
});

describe('sugestões (pendentes de confirmação)', () => {
  it('por sinônimo e por alerta; colunas sem pista ficam sem sugestão', () => {
    expect(suggestMapping('contacts', H)).toEqual({
      ID: { suggestedClass: 'standard', suggestedField: 'external_id', alert: null },
      Nome: { suggestedClass: 'standard', suggestedField: 'full_name', alert: null },
      'E-mail': { suggestedClass: 'standard', suggestedField: 'email', alert: null },
      Celular: { suggestedClass: 'standard', suggestedField: 'whatsapp', alert: null },
      Tipo: { suggestedClass: 'standard', suggestedField: 'universe', alert: null },
      Cidade: { suggestedClass: null, suggestedField: null, alert: null },
      Saúde: { suggestedClass: 'sensitive', suggestedField: null, alert: 'sensitive' },
      Reclamações: { suggestedClass: 'ignored', suggestedField: null, alert: 'restricted' },
      Obs: { suggestedClass: null, suggestedField: null, alert: null },
    });
  });

  it('a sugestão não é um mapeamento confirmado (formato recusado)', () => {
    err(() => resolveMapping('contacts', H, suggestMapping('contacts', H)), 'invalid_mapping');
  });
});
