export type DateFormat = 'dmy' | 'mdy' | 'ymd';
export type DateResult =
  { ok: true; value: string; assumedTimezone: boolean } | { ok: false; code: 'invalid_date' };

const ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const SLASH = /^(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;

/** Verifica se o fuso existe (IANA). */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function offsetMs(tz: string, utcMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Hora local de um fuso → instante UTC (sem bibliotecas; `Intl`). */
export function zonedToUtc(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
  ms: number,
  tz: string,
): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  let utc = guess - offsetMs(tz, guess);
  utc = guess - offsetMs(tz, utc);
  return utc;
}

function validCalendar(y: number, mo: number, d: number, h: number, mi: number, s: number) {
  if (y < 1900 || y > 2999 || mo < 1 || mo > 12 || h > 23 || mi > 59 || s > 59) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/**
 * Data/hora → ISO UTC. Sem fuso explícito, usa o fuso da organização (D7) e marca a
 * suposição. Ano com 2 dígitos, número serial do Excel e formatos fora do declarado
 * (A4; `dmy` por padrão) são recusados — nunca adivinhados.
 */
export function normalizeDate(value: string, format: DateFormat, timeZone: string): DateResult {
  const v = value.trim();
  let y: number, mo: number, d: number, h: number, mi: number, s: number;
  let ms = 0;
  let offset: string | undefined;
  const iso = ISO.exec(v);
  if (iso) {
    [y, mo, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
    h = Number(iso[4] ?? 0);
    mi = Number(iso[5] ?? 0);
    s = Number(iso[6] ?? 0);
    ms = Number((iso[7] ?? '0').padEnd(3, '0').slice(0, 3));
    offset = iso[8];
  } else {
    const m = SLASH.exec(v);
    if (!m) return { ok: false, code: 'invalid_date' };
    const [a, b, c] = [m[1]!, m[2]!, m[3]!];
    if (format === 'ymd') {
      if (a.length !== 4 || c.length > 2) return { ok: false, code: 'invalid_date' };
      [y, mo, d] = [Number(a), Number(b), Number(c)];
    } else {
      if (c.length !== 4 || a.length > 2) return { ok: false, code: 'invalid_date' };
      y = Number(c);
      [d, mo] = format === 'dmy' ? [Number(a), Number(b)] : [Number(b), Number(a)];
    }
    h = Number(m[4] ?? 0);
    mi = Number(m[5] ?? 0);
    s = Number(m[6] ?? 0);
  }
  if (!validCalendar(y, mo, d, h, mi, s)) return { ok: false, code: 'invalid_date' };
  if (offset) {
    const sign = offset === 'Z' ? 0 : offset[0] === '-' ? -1 : 1;
    const digits = offset.replace(/[^0-9]/g, '');
    const off =
      sign === 0 ? 0 : sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2))) * 60_000;
    return {
      ok: true,
      value: new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms) - off).toISOString(),
      assumedTimezone: false,
    };
  }
  return {
    ok: true,
    value: new Date(zonedToUtc(y, mo, d, h, mi, s, ms, timeZone)).toISOString(),
    assumedTimezone: true,
  };
}
