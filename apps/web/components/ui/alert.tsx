import type { ReactNode } from 'react';

type Tone = 'info' | 'erro' | 'sucesso' | 'aviso';
const tones: Record<Tone, string> = {
  info: 'border-petroleo/30 bg-petroleo-claro text-petroleo-escuro dark:text-petroleo',
  sucesso: 'border-petroleo/30 bg-petroleo-claro text-petroleo-escuro dark:text-petroleo',
  aviso: 'border-ambar/50 bg-ambar-claro text-tinta',
  erro: 'border-erro/30 bg-erro-claro text-erro',
};

export function Alert({ tone = 'info', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <div
      role={tone === 'erro' ? 'alert' : 'status'}
      className={`rounded-[var(--radius-campo)] border px-3.5 py-3 text-[0.93rem] leading-snug ${tones[tone]}`}
    >
      {children}
    </div>
  );
}
