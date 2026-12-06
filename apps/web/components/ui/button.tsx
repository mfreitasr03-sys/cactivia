import type { ButtonHTMLAttributes } from 'react';

type Variant = 'primario' | 'secundario' | 'discreto' | 'perigo';

const base =
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[var(--radius-campo)] px-4 h-10 text-[0.95rem] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-55';
const variants: Record<Variant, string> = {
  primario: 'bg-petroleo text-white hover:bg-petroleo-escuro',
  secundario:
    'border border-linha bg-superficie text-tinta hover:border-petroleo hover:text-petroleo',
  discreto: 'text-petroleo hover:bg-petroleo-claro',
  perigo: 'border border-erro/40 bg-superficie text-erro hover:bg-erro-claro',
};

export function buttonClasses(variant: Variant = 'primario', extra = '') {
  return `${base} ${variants[variant]} ${extra}`;
}

export function Button({
  variant = 'primario',
  className = '',
  busy = false,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean }) {
  return (
    <button
      {...props}
      disabled={props.disabled || busy}
      aria-busy={busy}
      className={buttonClasses(variant, className)}
    >
      {children}
    </button>
  );
}
