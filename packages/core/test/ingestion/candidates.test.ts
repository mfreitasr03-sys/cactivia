import { describe, expect, it } from 'vitest';
import {
  eventDedupKey,
  neutralizeCell,
  readCsvImport,
  type ActivityCandidate,
  type CanonicalCandidate,
  type ContactCandidate,
} from '../../src/ingestion';
import { CTX, classify, collect, latin1, source, utf8 } from './helpers';

const HEAD =
  'ID;Nome;E-mail;Celular;Tipo;Empresa;CNPJ;Negócio;Status;Valor;Moeda;Atualizado em;Última interação;Obs interna;Reclamações\n';
const MAP = {
  version: 1,
  fields: {
    external_id: 'ID',
    full_name: 'Nome',
    email: 'E-mail',
    whatsapp: 'Celular',
    universe: 'Tipo',
    company_name: 'Empresa',
    company_document: 'CNPJ',
    deal_title: 'Negócio',
    deal_status: 'Status',
    deal_amount: 'Valor',
    deal_currency: 'Moeda',
    updated_at: 'Atualizado em',
    last_interaction_at: 'Última interação',
  } as Record<string, string>,
  columns: {} as Record<string, string>,
};
MAP.columns = classify(HEAD.trim().split(';'), MAP.fields, { Reclamações: 'restricted' });

async function run(
  body: string,
  map: object = MAP,
  kind: 'contacts' | 'activities' = 'contacts',
  enc = utf8,
) {
  const imp = await readCsvImport(source(enc(body)), { ...CTX, kind, columnMap: map });
  const out = await collect(imp.candidates);
  return { out, imp, report: imp.coverage() };
}
const C = (c: CanonicalCandidate) => c as ContactCandidate;

describe('contatos', () => {
  it('linha completa: normalizada, com suposições registradas e só colunas mapeadas no original', async () => {
    const { out } = await run(
      HEAD +
        'c1;  Ana  Souza ;ANA@Exemplo.test;(11) 98765-4321;Cliente;Comércio Silva Ltda;11.222.333/0001-81;Renovação;Perdido;1.500,00;BRL;05/02/2026;10/01/2026 09:00;nota interna;Reclamou no Procon\n',
    );
    const c = C(out[0]!);
    expect(c.status).toBe('valid');
    expect(c.identity).toEqual({
      externalId: 'c1',
      emails: ['ana@exemplo.test'],
      phones: ['+5511987654321'],
    });
    expect(c.contact).toMatchObject({
      fullName: 'Ana Souza',
      universe: 'customer',
      lastInteractionAt: '2026-01-10T12:00:00.000Z',
      company: {
        name: 'Comércio Silva Ltda',
        nameNormalized: 'comercio silva ltda',
        document: '11222333000181',
      },
      deal: { title: 'Renovação', status: 'lost', amount: '1500.00', currency: 'BRL' },
      permissionEvidence: null,
    });
    expect(c.observedAt).toBe('2026-02-05T03:00:00.000Z');
    expect(c.assumptions).toEqual(
      expect.arrayContaining([
        { field: 'whatsapp', kind: 'country_code', value: '+55' },
        { field: 'updated_at', kind: 'timezone', value: 'America/Sao_Paulo' },
      ]),
    );
    expect(Object.keys(c.raw)).not.toContain('Obs interna'); // minimização
    expect(JSON.stringify(c)).not.toContain('nota interna'); // `ignored` não alimenta o candidato
    expect(c.raw['Nome']).toBe('  Ana  Souza '); // original preservado
    // D13: restrito separado, fora dos dados do contato — e fora do `raw`
    // (2.7c-4: `raw` persiste no canônico, valor restrito não pode ir junto).
    expect(c.restricted).toEqual({ Reclamações: 'Reclamou no Procon' });
    expect(Object.keys(c.raw)).not.toContain('Reclamações');
    expect(JSON.stringify(c.raw)).not.toContain('Procon');
    expect(c.hasRestrictedData).toBe(true);
    expect(JSON.stringify(c.contact)).not.toContain('Procon');
  });

  it('Latin-1 com ";" gera os mesmos candidatos que UTF-8', async () => {
    const body = HEAD + 'c1;João;joao@exemplo.test;;Lead;;;;;;;;;;\n';
    expect((await run(body, MAP, 'contacts', latin1)).out).toEqual((await run(body)).out);
  });

  it('A12: e-mail inválido com telefone válido → linha válida, e-mail descartado com erro de campo', async () => {
    const c = C((await run(HEAD + 'c2;Bia;bia@;11987654321;Lead;;;;;;;;;;\n')).out[0]!);
    expect(c.status).toBe('valid');
    expect(c.identity.emails).toEqual([]);
    expect(c.issues).toContainEqual({ level: 'field', code: 'invalid_email', field: 'email' });
  });

  it('sem chave de identidade válida → inválida', async () => {
    const c = (await run(HEAD + ';Sem chave;nao-e-email;123;Lead;;;;;;;;;;\n')).out[0]!;
    expect(c.status).toBe('invalid');
    expect(c.issues.map((i) => i.code)).toContain('identity_missing');
  });

  it('universo: valor desconhecido invalida; regra explícita cobre ausência', async () => {
    expect((await run(HEAD + 'c3;X;x@exemplo.test;;Parceiro;;;;;;;;;;\n')).out[0]!.status).toBe(
      'invalid',
    );
    const { universe: _u, ...noUniverseFields } = MAP.fields;
    void _u;
    const noUniverse = {
      version: 1,
      fields: noUniverseFields,
      columns: { ...MAP.columns, Tipo: 'ignored' },
      options: { universeDefault: 'lead' },
    };
    expect(
      C((await run(HEAD + 'c3;X;x@exemplo.test;;;;;;;;;;;;\n', noUniverse)).out[0]!).contact
        .universe,
    ).toBe('lead');
  });

  it('status sem correspondência fica nulo (nunca `open`); valor original guardado', async () => {
    const c = C((await run(HEAD + 'c4;X;x@exemplo.test;;Lead;;;Projeto;Pausado;;;;;;\n')).out[0]!);
    expect(c.contact.deal).toMatchObject({ status: null, statusRaw: 'Pausado' });
    expect(c.issues).toContainEqual({
      level: 'field',
      code: 'unmapped_value',
      field: 'deal_status',
    });
    const noStatus = C((await run(HEAD + 'c5;X;y@exemplo.test;;Lead;;;Projeto;;;;;;;\n')).out[0]!);
    expect(noStatus.contact.deal?.status).toBeNull();
  });

  it('moeda (C3): sem moeda o valor é descartado; símbolo vale; padrão só por regra explícita', async () => {
    const semMoeda = C((await run(HEAD + 'c6;X;a@exemplo.test;;Lead;;;N;;100,00;;;;;\n')).out[0]!);
    expect(semMoeda.contact.deal).toMatchObject({ amount: null, currency: null });
    expect(semMoeda.issues).toContainEqual({
      level: 'field',
      code: 'currency_missing',
      field: 'deal_amount',
    });
    const simbolo = C(
      (await run(HEAD + 'c7;X;b@exemplo.test;;Lead;;;N;;R$ 100,00;;;;;\n')).out[0]!,
    );
    expect(simbolo.contact.deal).toMatchObject({ amount: '100.00', currency: 'BRL' });
    expect(simbolo.assumptions.some((a) => a.kind === 'currency')).toBe(false);
    const regra = C(
      (
        await run(HEAD + 'c8;X;c@exemplo.test;;Lead;;;N;;100,00;;;;;\n', {
          ...MAP,
          options: { defaultCurrency: 'BRL' },
        })
      ).out[0]!,
    );
    expect(regra.contact.deal).toMatchObject({ amount: '100.00', currency: 'BRL' });
    expect(regra.assumptions).toContainEqual({
      field: 'deal_currency',
      kind: 'currency',
      value: 'BRL',
    });
  });

  it('evidência de permissão: só normalizada; incompleta é descartada', async () => {
    const H2 = 'E-mail;Tipo;Finalidade;Base;Captura;Evidência\n';
    const M2 = {
      version: 1,
      fields: {
        email: 'E-mail',
        universe: 'Tipo',
        permission_purpose: 'Finalidade',
        permission_legal_basis: 'Base',
        permission_captured_at: 'Captura',
        permission_evidence: 'Evidência',
      } as Record<string, string>,
      columns: {} as Record<string, string>,
    };
    M2.columns = classify(H2.trim().split(';'), M2.fields);
    const { out } = await run(
      H2 +
        'a@exemplo.test;Lead;Reativação comercial;Consentimento;01/02/2026;Formulário site v2\n' +
        'b@exemplo.test;Lead;Reativação comercial;;01/02/2026;Formulário\n',
      M2,
    );
    expect(C(out[0]!).contact.permissionEvidence).toEqual({
      purpose: 'commercial_reactivation',
      legalBasis: 'consent',
      capturedAt: '2026-02-01T03:00:00.000Z',
      evidence: 'Formulário site v2',
    });
    expect(C(out[1]!).contact.permissionEvidence).toBeNull();
    expect(out[1]!.issues.map((i) => i.code)).toContain('permission_evidence_incomplete');
  });
});

describe('D4 dentro do arquivo', () => {
  const H3 = 'ID;E-mail;Celular;Tipo;Negócio\n';
  const M3 = {
    version: 1,
    fields: {
      external_id: 'ID',
      email: 'E-mail',
      whatsapp: 'Celular',
      universe: 'Tipo',
      deal_title: 'Negócio',
    },
    columns: {} as Record<string, string>,
  };
  M3.columns = classify(H3.trim().split(';'), M3.fields);

  it('mesma identidade em outra linha (outro negócio) é permitida; linha idêntica é duplicada', async () => {
    const { out } = await run(
      H3 +
        'x1;ana@exemplo.test;11987654321;Lead;Projeto A\n' +
        'x1;ana@exemplo.test;11987654321;Lead;Projeto B\n' +
        'x1;ana@exemplo.test;11987654321;Lead;Projeto A\n' +
        ';ana@exemplo.test;;Lead;Projeto C\n',
      M3,
    );
    expect(out.map((c) => c.status)).toEqual(['valid', 'valid', 'duplicate_in_file', 'valid']);
    expect(out[2]!.inFile).toMatchObject({ status: 'duplicate_in_file', duplicateOfRow: 1 });
    expect(
      new Set(out.filter((c) => c.status === 'valid').map((c) => c.inFile.identityGroup)).size,
    ).toBe(1);
  });

  it('chaves que apontam para identidades diferentes → conflito, sem mescla', async () => {
    const { out } = await run(
      H3 +
        'x1;ana@exemplo.test;;Lead;A\n' +
        'x2;bia@exemplo.test;11987654321;Lead;B\n' +
        ';ana@exemplo.test;11987654321;Lead;C\n' + // e-mail de x1, telefone de x2
        'x3;ana@exemplo.test;;Lead;D\n', // id externo diferente para o e-mail de x1
      M3,
    );
    expect(out.map((c) => c.status)).toEqual(['valid', 'valid', 'conflict', 'conflict']);
    expect(out[2]!.inFile).toMatchObject({ status: 'conflict', conflictingRows: [1, 2] });
    expect(out[3]!.inFile).toMatchObject({ status: 'conflict', conflictingRows: [1] });
    expect(out[2]!.issues.map((i) => i.code)).toContain('identity_conflict_in_file');
  });
});

describe('atividades', () => {
  const H4 = 'E-mail;Tipo;Direção;Data;Assunto;Descrição;ID atividade;Reclamação\n';
  const M4 = {
    version: 1,
    fields: {
      contact_email: 'E-mail',
      type: 'Tipo',
      direction: 'Direção',
      occurred_at: 'Data',
      summary: 'Assunto',
      body: 'Descrição',
      activity_external_id: 'ID atividade',
    },
    columns: {} as Record<string, string>,
  };
  M4.columns = classify(H4.trim().split(';'), M4.fields, { Reclamação: 'restricted' });

  it('tipo e direção por dicionário; sem correspondência → other; direção nunca atribuída', async () => {
    const { out } = await run(
      H4 +
        'ana@exemplo.test;Ligação;Saída;10/03/2026 14:30;Retorno;"linha 1\nlinha 2";a-1;\n' +
        'ana@exemplo.test;Webinar;;11/03/2026;;;a-2;\n' +
        'ana@exemplo.test;Nota;;12/03/2026;;;a-3;Cliente reclamou\n' +
        'ana@exemplo.test;Nota;;;;;a-4;\n',
      M4,
      'activities',
    );
    const a = out.map((c) => (c as ActivityCandidate).activity);
    expect(a[0]).toMatchObject({
      type: 'call',
      direction: 'outbound',
      occurredAt: '2026-03-10T17:30:00.000Z',
      body: 'linha 1\nlinha 2',
      sourceRef: 'a-1',
      occurredAtAssumedTz: true,
    });
    expect(a[1]).toMatchObject({ type: 'other', typeRaw: 'Webinar', direction: null });
    expect(out[2]!.hasRestrictedData).toBe(true);
    expect(out[3]!.status).toBe('invalid');
    expect(out[3]!.issues.map((i) => i.code)).toContain('occurred_at_missing');
  });

  it('dedup_key do evento: referência de origem quando houver; senão conteúdo + contato resolvido', () => {
    const base = {
      dataSourceId: 'ds',
      contactId: 'c',
      type: 'note',
      occurredAt: '2026-01-01T00:00:00.000Z',
      summary: 's',
      body: null,
    };
    const withRef = eventDedupKey({ ...base, sourceRef: 'a-1' });
    expect(withRef).toMatch(/^src:[0-9a-f]{64}$/);
    expect(eventDedupKey({ ...base, sourceRef: 'a-1', body: 'outro' })).toBe(withRef);
    const h = eventDedupKey({ ...base, sourceRef: null });
    expect(h).toMatch(/^h:[0-9a-f]{64}$/);
    expect(eventDedupKey({ ...base, sourceRef: null, body: 'x' })).not.toBe(h);
    expect(eventDedupKey({ ...base, sourceRef: null, contactId: 'd' })).not.toBe(h);
  });
});

describe('determinismo, diagnóstico e relatório', () => {
  const BODY =
    HEAD +
    'c1;Ana;ana@exemplo.test;11987654321;Cliente;;;;;;;;10/01/2026;;\nc2;Bia;bia@;;Lead;;;;;;;;;;\n';

  it('mesmos bytes e mapeamento → saída idêntica', async () => {
    expect((await run(BODY)).out).toEqual((await run(BODY)).out);
  });

  it('A10: diagnóstico informa o que veio, o que falta e as limitações', async () => {
    const { report, imp } = await run(BODY);
    expect(imp.header).toMatchObject({ encoding: 'utf-8', delimiter: ';' });
    expect(report.rows).toBe(2);
    expect(report.byStatus).toMatchObject({ valid: 2, invalid: 0 }); // c2 tem id externo (D4)
    expect(report.filled).toMatchObject({ external_id: 2, email: 1, last_interaction_at: 1 });
    expect(report.issues).toEqual({ invalid_email: 1 });
    expect(report.dateRange['last_interaction_at']).toEqual({
      min: '2026-01-10T03:00:00.000Z',
      max: '2026-01-10T03:00:00.000Z',
    });
    // Sem colunas de evidência: os contatos entram sem permissão (não autoriza contato).
    expect(report.limitations).toEqual(['no_permission_evidence', 'restricted_columns_present']);
    expect(report.ignoredColumns).toEqual(['Obs interna']); // só o nome, nunca o conteúdo
    expect(JSON.stringify(report)).not.toContain('nota interna');
  });

  it('fórmulas neutralizadas no relatório exportado', () => {
    for (const v of ['=SOMA(A1)', '+1', '-2', '@x', '\tx', '\rx'])
      expect(neutralizeCell(v)).toBe(`'${v}`);
    expect(neutralizeCell('Ana')).toBe('Ana');
  });
});

describe('compatibilidade com os CHECKs do banco (PR 2.2), sem banco', () => {
  it('candidatos válidos respeitam formatos e listas das tabelas canônicas', async () => {
    const { out } = await run(
      HEAD +
        'c1;Ana;ANA@exemplo.test;(11) 98765-4321;Cliente;Empresa X;11.222.333/0001-81;N;Ganho;R$ 10,00;;;;;\n' +
        'c2;Bia;bia@exemplo.test;+44 20 7946 0958;Lead;;;N;Aberto;5,5;usd;;;;\n',
    );
    for (const c of out.map(C)) {
      expect(c.status).toBe('valid');
      for (const ch of c.contact.channels) {
        if (ch.channel === 'email') {
          expect(ch.value).toMatch(/^[^@\s]+@[^@\s]+$/);
          expect(ch.value).toBe(ch.value.toLowerCase());
        } else {
          expect(ch.value).toMatch(/^\+[1-9][0-9]{7,14}$/);
        }
      }
      expect(['customer', 'lead']).toContain(c.contact.universe);
      const d = c.contact.deal!;
      expect([null, 'open', 'won', 'lost']).toContain(d.status);
      if (d.amount !== null) expect(d.currency).toMatch(/^[A-Z]{3}$/);
      if (c.contact.company?.document) expect(c.contact.company.document).toMatch(/^[0-9]{14}$/);
      expect((c.identity.externalId ?? '').length).toBeLessThanOrEqual(500);
    }
  });
});
