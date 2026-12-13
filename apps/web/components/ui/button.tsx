import type { ButtonHTMLAttributes } from 'react';

type Variant = 'primario' | 'secundario' | 'discreto' | 'perigo';

/*
 * Botão base v2 (mistura aprovada): pílula, alvo de toque de 48px,
 * fonte grande e peso forte. O primário é o menta de ação nos dois
 * temas, com texto verde bem escuro por cima (contraste >= 4.5:1).
 */
const base =
  'inline-flex max-w-full items-center justify-center gap-2 rounded-full px-5 py-2 text-center leading-tight min-h-12 text-base font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-55';
const variants: Record<Variant, string> = {
  // botao-primario: anel interno de foco contra o menta (globals.css).
  primario: 'botao-primario bg-acao text-sobre-acao hover:opacity-90',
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
      {busy ? (
        <span
          aria-hidden="true"
          className="indicador-carregando inline-block h-4 w-4 shrink-0 rounded-full border-2 border-current border-t-transparent opacity-70"
        />
      ) : null}
      {busy ? <span className="sr-only">Carregando…</span> : null}
      {children}
    </button>
  );
}
