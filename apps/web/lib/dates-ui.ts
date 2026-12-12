/**
 * Datas e horários da interface, sempre no fuso da organização.
 *
 * O servidor roda em UTC: formatar sem `timeZone` exibia o horário UTC
 * (3h à frente de São Paulo) e telas diferentes divergiam. Toda data
 * exibida passa por aqui com o fuso da organização; sem fuso informado,
 * o padrão é America/Sao_Paulo — nunca o fuso do servidor.
 */

export const DEFAULT_TIME_ZONE = 'America/Sao_Paulo';

function safeTimeZone(timeZone: string | undefined): string {
  if (!timeZone) return DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('pt-BR', { timeZone });
    return timeZone;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

/** Data e hora curtas no fuso dado: "12/12/2026, 14:51". Inválida → "—". */
export function formatDateTime(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: safeTimeZone(timeZone),
  });
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: string;
  minute: string;
}

function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: get('hour'),
    minute: get('minute'),
  };
}

/**
 * Data amigável estilo lista de conversas, no fuso da organização:
 * hoje → hora; ontem → "ontem"; mesmo ano → dd/mm; outro ano → dd/mm/aaaa.
 * Sem data ou inválida → "—".
 */
export function friendlyDate(iso: string | null, now: Date, timeZone?: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const tz = safeTimeZone(timeZone);
  const d = zonedParts(date, tz);
  const n = zonedParts(now, tz);
  const dayMs = 86_400_000;
  const diffDays = Math.round(
    (Date.UTC(n.year, n.month - 1, n.day) - Date.UTC(d.year, d.month - 1, d.day)) / dayMs,
  );
  if (diffDays === 0) return `${d.hour}:${d.minute}`;
  if (diffDays === 1) return 'ontem';
  const dayMonth = `${String(d.day).padStart(2, '0')}/${String(d.month).padStart(2, '0')}`;
  return d.year === n.year ? dayMonth : `${dayMonth}/${d.year}`;
}
