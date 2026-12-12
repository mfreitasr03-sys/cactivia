import { statusLabel, statusTone, type StatusTone } from '../../lib/imports-ui';

/**
 * Selo e ícone de estado da importação (F3): cores só por token, com
 * contraste legível nos dois temas (mesmos pares provados na F2).
 */
const TONE_CLASSES: Record<StatusTone, string> = {
  sucesso: 'bg-petroleo-claro text-petroleo-escuro dark:text-petroleo',
  erro: 'bg-erro-claro text-erro',
  aviso: 'bg-ambar-claro text-tinta',
  andamento: 'bg-petroleo-claro text-petroleo-escuro dark:text-petroleo',
  neutro: 'border border-linha bg-papel text-tinta-suave',
};

export function StatusBadge({ status }: { status: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${TONE_CLASSES[statusTone(status)]}`}
    >
      {statusTone(status) === 'andamento' ? (
        <span aria-hidden="true" className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
      ) : null}
      {statusLabel(status)}
    </span>
  );
}

/** Ícone circular do estado, decorativo (o selo ao lado diz o estado). */
export function StatusIcon({ status }: { status: string }) {
  const tone = statusTone(status);
  const path =
    tone === 'sucesso' ? (
      <path d="m5 12.5 4.5 4.5L19 7.5" strokeLinecap="round" strokeLinejoin="round" />
    ) : tone === 'erro' ? (
      <path d="m7 7 10 10M17 7 7 17" strokeLinecap="round" />
    ) : tone === 'aviso' ? (
      <>
        <circle cx="12" cy="12" r="8.5" />
        <path d="m6 6 12 12" strokeLinecap="round" />
      </>
    ) : tone === 'andamento' ? (
      <>
        <path d="M12 21a9 9 0 1 1 9-9" strokeLinecap="round" />
        <path d="M21 3v6h-6" strokeLinecap="round" strokeLinejoin="round" />
      </>
    ) : (
      <>
        <path d="M7 3h7l5 5v13H7z" strokeLinejoin="round" />
        <path d="M14 3v5h5" strokeLinejoin="round" />
      </>
    );
  return (
    <span
      aria-hidden="true"
      className={`grid h-12 w-12 shrink-0 place-items-center rounded-full ${TONE_CLASSES[tone]}`}
    >
      <svg
        viewBox="0 0 24 24"
        className="h-6 w-6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
      >
        {path}
      </svg>
    </span>
  );
}
