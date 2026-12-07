import { toCandidate, type CandidateContext } from './candidate';
import {
  inspectCsv,
  readCsvRecords,
  type ByteSource,
  type CsvHeader,
  type ReadContext,
} from './csv';
import { IdentityTracker } from './identity';
import { resolveMapping, type ResolvedMapping } from './mapping';
import { isValidTimeZone } from './normalize/date';
import { CoverageAccumulator, type CoverageReport } from './report';
import { IngestionError, type CanonicalCandidate, type SourceRecord } from './types';

/**
 * Etapas 2 e 3, independentes da origem: SourceRecord → CanonicalCandidate, com a
 * situação dentro do conjunto (D4). Um conector futuro chama esta mesma função.
 */
export async function* toCandidates(
  records: AsyncIterable<SourceRecord>,
  mapping: ResolvedMapping,
  ctx: CandidateContext,
): AsyncGenerator<CanonicalCandidate> {
  if (!isValidTimeZone(ctx.timeZone))
    throw new IngestionError('invalid_timezone', { timeZone: ctx.timeZone });
  const tracker = new IdentityTracker();
  for await (const rec of records) yield tracker.apply(toCandidate(rec, mapping, ctx));
}

export interface CsvImport {
  header: CsvHeader;
  mapping: ResolvedMapping;
  candidates: AsyncGenerator<CanonicalCandidate>;
  /** Diagnóstico acumulado; completo depois de consumir `candidates`. */
  coverage: () => CoverageReport;
}

/** Atalho do CSV: inspeção, validação do mapeamento e candidatos em streaming. */
export async function readCsvImport(
  source: ByteSource,
  input: { columnMap: unknown } & ReadContext & CandidateContext,
): Promise<CsvImport> {
  const opts =
    (input.columnMap as { options?: { encoding?: never; delimiter?: never } } | null)?.options ??
    {};
  const header = await inspectCsv(source, { encoding: opts.encoding, delimiter: opts.delimiter });
  const mapping = resolveMapping(input.kind, header.headers, input.columnMap);
  const acc = new CoverageAccumulator(mapping);
  async function* run() {
    for await (const c of toCandidates(readCsvRecords(source, header, input), mapping, input)) {
      acc.add(c);
      yield c;
    }
  }
  return { header, mapping, candidates: run(), coverage: () => acc.report() };
}
