import { describe, expect, it } from 'vitest';
import {
  IngestionError,
  LIMITS,
  detectDelimiter,
  detectEncoding,
  inspectCsv,
  readCsvRecords,
} from '../../src/ingestion';
import { collect, latin1, source, utf16le, utf8, utf8Bom } from './helpers';

const CTX = { kind: 'contacts' as const, dataSourceId: 'ds', importJobId: 'job' };
const TEXT =
  'Nome;E-mail;Observação\nJoão Ação;joao@exemplo.test;"linha 1\nlinha 2; com ""aspas"""\n';

async function rows(buf: Uint8Array, opts = {}) {
  const h = await inspectCsv(source(buf), opts);
  return { h, recs: await collect(readCsvRecords(source(buf), h, CTX)) };
}
async function readAll(buf: Uint8Array, opts = {}) {
  const h = await inspectCsv(source(buf, 65536), opts);
  return collect(readCsvRecords(source(buf, 65536), h, CTX));
}
const fatal = async (p: Promise<unknown>, code: string) => {
  await expect(p).rejects.toBeInstanceOf(IngestionError);
  await expect(p).rejects.toMatchObject({ code });
};

describe('codificação (A2)', () => {
  it.each([
    ['UTF-8 sem BOM', utf8(TEXT), 'utf-8'],
    ['UTF-8 com BOM', utf8Bom(TEXT), 'utf-8'],
    ['Windows-1252', latin1(TEXT), 'windows-1252'],
    ['UTF-16 com BOM', utf16le(TEXT), 'utf-16le'],
  ])('%s: detectada e lida com os mesmos valores', async (_n, buf, enc) => {
    expect(await detectEncoding(source(buf))).toBe(enc);
    const { h, recs } = await rows(buf);
    expect(h.headers).toEqual(['Nome', 'E-mail', 'Observação']);
    expect(recs[0]!.fields).toEqual({
      Nome: 'João Ação',
      'E-mail': 'joao@exemplo.test',
      Observação: 'linha 1\nlinha 2; com "aspas"',
    });
  });

  it('Latin-1 com ";" produz o mesmo resultado que UTF-8', async () => {
    const a = await rows(latin1(TEXT));
    const b = await rows(utf8(TEXT));
    expect(a.recs.map((r) => r.fields)).toEqual(b.recs.map((r) => r.fields));
  });

  it('byte inválido em UTF-8 no fim do arquivo leva à releitura inteira em Windows-1252', async () => {
    const buf = Buffer.concat([utf8('a;b\n'), utf8('x;y\n'.repeat(5000)), latin1('ç;ã\n')]);
    expect(await detectEncoding(source(buf, 4096))).toBe('windows-1252');
  });
});

describe('separador (A3)', () => {
  it.each([';', ',', '\t', '|'])('detecta "%s"', async (d) => {
    const { h, recs } = await rows(utf8(`a${d}b${d}c\n1${d}"x${d}y"${d}3\n`));
    expect(h.delimiter).toBe(d);
    expect(recs[0]!.fields).toEqual({ a: '1', b: `x${d}y`, c: '3' });
  });

  it('valor com vírgula decimal sem aspas não confunde ";" (cabeçalho decide)', () => {
    expect(detectDelimiter('nome;valor\nAna;1.234,56\nBia;99,90\n', true)).toBe(';');
  });

  it('ambiguidade: erro estrutural; configuração explícita resolve', async () => {
    const buf = utf8('a;b,c\n1;2,3\n');
    await fatal(inspectCsv(source(buf)), 'delimiter_ambiguous');
    await expect(inspectCsv(source(buf))).rejects.toMatchObject({
      details: { candidates: [';', ','] },
    });
    expect((await inspectCsv(source(buf), { delimiter: ',' })).headers).toEqual(['a;b', 'c']);
  });

  it('uma coluna só: erro estrutural, salvo separador declarado', async () => {
    await fatal(inspectCsv(source(utf8('email\na@x.test\n'))), 'delimiter_undetected');
    expect(
      (await inspectCsv(source(utf8('email\na@x.test\n')), { delimiter: ';' })).headers,
    ).toEqual(['email']);
  });

  it('linhas vazias não atrapalham a detecção', () => {
    expect(detectDelimiter('a;b\n\n1;2\n\n3;4\n', true)).toBe(';');
  });
});

describe('estrutura', () => {
  it.each([
    ['arquivo vazio', utf8(''), 'empty_file'],
    ['só BOM e espaços', utf8Bom('  \n'), 'empty_file'],
    ['cabeçalho duplicado (caixa e acento)', utf8('Email;EMAIL;x\n1;2;3\n'), 'duplicate_header'],
    ['cabeçalho vazio', utf8('a;;c\n1;2;3\n'), 'empty_header'],
    [
      'mais de 200 colunas',
      utf8(Array.from({ length: LIMITS.maxColumns + 1 }, (_, i) => `c${i}`).join(';') + '\n'),
      'too_many_columns',
    ],
  ])('%s → erro estrutural', async (_n, buf, code) => {
    await fatal(inspectCsv(source(buf)), code);
  });

  it('aspas não fechadas interrompem a leitura', async () => {
    const buf = utf8('a;b\n1;"sem fim\n2;3\n');
    await fatal(readAll(buf, { delimiter: ';' }), 'unclosed_quote');
  });

  it('mais de 100 mil linhas interrompe a leitura', async () => {
    const buf = utf8('a;b\n' + '1;2\n'.repeat(LIMITS.maxRows + 1));
    const h = await inspectCsv(source(buf, 65536));
    await fatal(collect(readCsvRecords(source(buf, 65536), h, CTX)), 'too_many_rows');
  });

  it('número de colunas divergente é erro da linha; linha vazia é marcada', async () => {
    const buf = utf8('a;b;c\n1;2\n;;\n4;5;6\n');
    // Linha divergente na amostra impede a detecção (A3): o separador é declarado.
    await fatal(inspectCsv(source(buf)), 'delimiter_undetected');
    const { recs } = await rows(buf, { delimiter: ';' });
    expect(recs.map((r) => r.issues?.map((i) => i.code))).toEqual([
      ['column_count_mismatch'],
      [],
      [],
    ]);
    expect(recs.map((r) => r.empty)).toEqual([false, true, false]);
    expect(recs.map((r) => (r.origin.ref.type === 'file' ? r.origin.ref.rowNumber : 0))).toEqual([
      1, 2, 3,
    ]);
  });
});

describe('registro lógico de 64 KB (A14)', () => {
  it('campo com quebras de linha entre aspas: limite vale para o registro, não para a linha física', async () => {
    const lines = Array.from({ length: 100 }, () => 'x'.repeat(700)).join('\n'); // ~70 KB, linhas de 700 B
    const buf = utf8(`a;b\n1;"${lines}"\n2;ok\n`);
    const { recs } = await rows(buf);
    expect(recs[0]!.issues?.map((i) => i.code)).toEqual(['record_too_large']);
    expect(recs[1]!.issues).toEqual([]);
  });

  it('registro exatamente no limite é aceito', async () => {
    const field = 'x'.repeat(LIMITS.maxRecordBytes - 2); // "1" + ";" + campo
    const { recs } = await rows(utf8(`a;b\n1;${field}\n`));
    expect(recs[0]!.issues).toEqual([]);
  });

  it('bytes UTF-8, não caracteres: 32.769 "ç" (65.538 bytes) excedem 64 KB', async () => {
    const { recs } = await rows(utf8(`a;b\n1;${'ç'.repeat(32_769)}\n2;${'ç'.repeat(32_000)}\n`), {
      delimiter: ';',
    });
    expect(recs.map((r) => r.issues?.map((i) => i.code))).toEqual([['record_too_large'], []]);
  });

  it('quebras de linha CRLF dentro de aspas contam; aspas e quebra final não', async () => {
    // 2 + 1 + campo (32.766 "x" + "\r\n" + 32.766 "x") = 65.537 bytes > 64 KB
    const big = `${'x'.repeat(32_766)}\r\n${'x'.repeat(32_766)}`;
    const ok = `${'x'.repeat(32_765)}\r\n${'x'.repeat(32_765)}`; // 65.535 bytes
    const { recs } = await rows(utf8(`a;b\r\n12;"${big}"\r\n12;"${ok}"\r\n`));
    expect(recs[0]!.fields['b']).toContain('\r\n');
    expect(recs.map((r) => r.issues?.map((i) => i.code))).toEqual([['record_too_large'], []]);
  });

  it('corte de proteção do leitor (csv-parse) interrompe a leitura inteira', async () => {
    const buf = utf8(`a;b\n1;"${'y'.repeat(LIMITS.parserMaxRecordSize + 10)}"\n`);
    await fatal(readAll(buf, { delimiter: ';' }), 'record_exceeds_hard_limit');
  });

  it('o corte do leitor vale para o registro lógico, mesmo em linhas físicas curtas', async () => {
    const lines = Array.from({ length: 1600 }, () => 'z'.repeat(700)).join('\n'); // ~1,1 MB
    await fatal(
      readAll(utf8(`a;b\n1;"${lines}"\n`), { delimiter: ';' }),
      'record_exceeds_hard_limit',
    );
  });
});

describe('streaming', () => {
  it('entrega a primeira linha antes de terminar de ler o arquivo', async () => {
    const body = utf8('a;b\n' + 'valor;outro\n'.repeat(200_000 / 2));
    const state = { finished: false };
    const src = async function* () {
      for (let i = 0; i < body.length; i += 16384) yield body.subarray(i, i + 16384);
      state.finished = true;
    };
    const h = await inspectCsv(src);
    state.finished = false; // a inspeção valida o UTF-8 lendo o arquivo inteiro
    const it = readCsvRecords(src, h, CTX);
    const first = await it.next();
    expect(first.value?.fields).toEqual({ a: 'valor', b: 'outro' });
    expect(state.finished).toBe(false);
    await it.return(undefined);
  });

  it('processa 100 mil linhas em fluxo', async () => {
    const buf = utf8('a;b\n' + 'x;y\n'.repeat(LIMITS.maxRows));
    const h = await inspectCsv(source(buf, 65536));
    let n = 0;
    for await (const rec of readCsvRecords(source(buf, 65536), h, CTX)) n += rec.empty ? 0 : 1;
    expect(n).toBe(LIMITS.maxRows);
  });
});
