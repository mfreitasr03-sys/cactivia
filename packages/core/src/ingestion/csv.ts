import { Readable } from 'node:stream';
import { parse } from 'csv-parse';
import { LIMITS } from './limits';
import { comparisonKey } from './normalize/text';
import { IngestionError, type ImportKind, type Issue, type SourceRecord } from './types';

/** Adaptador CSV (PR 2.4). Bytes → SourceRecord, em streaming. */

export type Encoding = 'utf-8' | 'windows-1252' | 'utf-16le' | 'utf-16be';
export type Delimiter = ';' | ',' | '\t' | '|';
export const DELIMITERS: readonly Delimiter[] = [';', ',', '\t', '|'];

/** Fonte relida do início a cada chamada (o arquivo fica guardado em partes). */
export type ByteSource = () => AsyncIterable<Uint8Array>;

export interface CsvOptions {
  encoding?: Encoding;
  delimiter?: Delimiter;
}

async function firstBytes(source: ByteSource, n: number): Promise<Uint8Array> {
  const out: number[] = [];
  for await (const chunk of source()) {
    for (const b of chunk) {
      out.push(b);
      if (out.length >= n) return Uint8Array.from(out);
    }
  }
  return Uint8Array.from(out);
}

async function isValidUtf8(source: ByteSource): Promise<boolean> {
  const dec = new TextDecoder('utf-8', { fatal: true });
  try {
    for await (const chunk of source()) dec.decode(chunk, { stream: true });
    dec.decode();
    return true;
  } catch {
    return false;
  }
}

/**
 * A2: BOM UTF-8/UTF-16 decide; sem BOM, UTF-8 estrito validado no arquivo inteiro;
 * se falhar, Windows-1252 desde o início (nunca troca no meio do arquivo).
 */
export async function detectEncoding(source: ByteSource): Promise<Encoding> {
  const b = await firstBytes(source, 3);
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return 'utf-8';
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le';
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be';
  return (await isValidUtf8(source)) ? 'utf-8' : 'windows-1252';
}

async function* decode(source: ByteSource, encoding: Encoding): AsyncGenerator<string> {
  const dec = new TextDecoder(encoding, { fatal: encoding === 'utf-8' });
  for await (const chunk of source()) {
    const s = dec.decode(chunk, { stream: true });
    if (s) yield s;
  }
  const tail = dec.decode();
  if (tail) yield tail;
}

/** Contagem de campos por registro, respeitando aspas (só para a detecção). */
function fieldCounts(text: string, delim: string, maxRecords: number, complete: boolean) {
  const counts: number[] = [];
  let fields = 1;
  let inQuotes = false;
  let atFieldStart = true;
  let content = false;
  const end = () => {
    if (content || fields > 1) counts.push(fields); // linhas vazias são ignoradas, como no leitor
    fields = 1;
    atFieldStart = true;
    content = false;
  };
  for (let i = 0; i < text.length && counts.length < maxRecords; i++) {
    const c = text[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') i++;
        else inQuotes = false;
      }
      continue;
    }
    if (c === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
      content = true;
    } else if (c === delim) {
      fields++;
      atFieldStart = true;
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      end();
    } else {
      atFieldStart = false;
      content = true;
    }
  }
  // Amostra cortada: o último registro pode estar incompleto e não entra.
  if (complete && counts.length < maxRecords) end();
  return counts;
}

/**
 * A3: separador detectado pelo cabeçalho (> 1 campo) e pela consistência das linhas
 * amostradas. Mais de uma interpretação possível → erro estrutural e configuração
 * explícita; nunca escolha arbitrária.
 */
export function detectDelimiter(sample: string, complete: boolean): Delimiter {
  const valid = DELIMITERS.filter((d) => {
    const counts = fieldCounts(sample, d, LIMITS.sniffRecords, complete);
    const header = counts[0];
    return header !== undefined && header > 1 && counts.every((n) => n === header);
  });
  if (valid.length === 1) return valid[0]!;
  if (valid.length === 0) throw new IngestionError('delimiter_undetected');
  throw new IngestionError('delimiter_ambiguous', { candidates: valid });
}

export interface CsvHeader {
  encoding: Encoding;
  delimiter: Delimiter;
  headers: string[];
}

async function sampleText(source: ByteSource, encoding: Encoding) {
  let text = '';
  for await (const s of decode(source, encoding)) {
    text += s;
    if (text.length >= LIMITS.sniffChars)
      return { text: text.slice(0, LIMITS.sniffChars), complete: false };
  }
  return { text, complete: true };
}

function validateHeaders(headers: string[]): string[] {
  if (headers.length > LIMITS.maxColumns) {
    throw new IngestionError('too_many_columns', {
      columns: headers.length,
      max: LIMITS.maxColumns,
    });
  }
  const trimmed = headers.map((h) => h.trim());
  const seen = new Set<string>();
  for (const h of trimmed) {
    if (h === '') throw new IngestionError('empty_header');
    const k = comparisonKey(h) || h;
    if (seen.has(k)) throw new IngestionError('duplicate_header', { header: h });
    seen.add(k);
  }
  return trimmed;
}

function parser(delimiter: Delimiter) {
  return parse({
    delimiter,
    quote: '"',
    escape: '"',
    bom: true,
    relax_column_count: true,
    skip_empty_lines: true,
    max_record_size: LIMITS.parserMaxRecordSize,
  });
}

function fatalFromParser(e: unknown): IngestionError {
  const code = (e as { code?: string }).code ?? '';
  if (code === 'CSV_QUOTE_NOT_CLOSED') return new IngestionError('unclosed_quote');
  if (code === 'CSV_MAX_RECORD_SIZE') return new IngestionError('record_exceeds_hard_limit');
  return new IngestionError('malformed_csv', { parser: code || String(e) });
}

async function* records(source: ByteSource, encoding: Encoding, delimiter: Delimiter) {
  const input = Readable.from(decode(source, encoding));
  const p = parser(delimiter);
  input.on('error', (e) => p.destroy(e));
  input.pipe(p);
  try {
    for await (const rec of p as AsyncIterable<string[]>) yield rec;
  } catch (e) {
    throw fatalFromParser(e);
  } finally {
    input.destroy();
  }
}

/** Codificação, separador e cabeçalhos (para o mapeamento e a prévia do PR 2.6). */
export async function inspectCsv(source: ByteSource, opts: CsvOptions = {}): Promise<CsvHeader> {
  const encoding = opts.encoding ?? (await detectEncoding(source));
  const { text, complete } = await sampleText(source, encoding);
  if (text.replace(/^\uFEFF/, '').trim() === '') throw new IngestionError('empty_file');
  const delimiter = opts.delimiter ?? detectDelimiter(text.replace(/^\uFEFF/, ''), complete);
  for await (const header of records(source, encoding, delimiter)) {
    return { encoding, delimiter, headers: validateHeaders(header) };
  }
  throw new IngestionError('empty_file');
}

const byteLen = (s: string) => Buffer.byteLength(s, 'utf8');

export interface ReadContext {
  kind: ImportKind;
  dataSourceId: string;
  importJobId: string;
}

/**
 * Registros do arquivo, um por vez (memória limitada). `rowNumber` = índice do registro
 * de dados (1 = primeiro após o cabeçalho). Problemas da linha viram `issues`;
 * problemas estruturais interrompem com `IngestionError`.
 */
export async function* readCsvRecords(
  source: ByteSource,
  header: CsvHeader,
  ctx: ReadContext,
): AsyncGenerator<SourceRecord> {
  let rowNumber = -1;
  for await (const rec of records(source, header.encoding, header.delimiter)) {
    rowNumber++;
    if (rowNumber === 0) continue;
    if (rowNumber > LIMITS.maxRows)
      throw new IngestionError('too_many_rows', { max: LIMITS.maxRows });
    const issues: Issue[] = [];
    // A14: limite aplicado ao registro lógico (campos + separadores, inclusive
    // quebras de linha dentro de aspas), não à linha física.
    const recordBytes = rec.reduce((n, f) => n + byteLen(f), 0) + Math.max(rec.length - 1, 0);
    if (recordBytes > LIMITS.maxRecordBytes) {
      issues.push({ level: 'row', code: 'record_too_large', detail: String(recordBytes) });
    }
    if (rec.length !== header.headers.length) {
      issues.push({
        level: 'row',
        code: 'column_count_mismatch',
        detail: `${rec.length}/${header.headers.length}`,
      });
    }
    const fields: Record<string, string | null> = {};
    header.headers.forEach((h, i) => {
      const v = rec[i];
      fields[h] = v === undefined ? null : v;
    });
    yield {
      kind: ctx.kind,
      origin: {
        dataSourceId: ctx.dataSourceId,
        ref: { type: 'file', importJobId: ctx.importJobId, rowNumber },
      },
      fields,
      issues,
      empty: rec.every((f) => f.trim() === ''),
    };
  }
}
