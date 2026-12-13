import type { InputHTMLAttributes, ReactNode, SelectHTMLAttributes } from 'react';

/* Campo base v2: raio de 20px, alvo de toque de 48px, fonte de 16px
   (abaixo disso o Safari do iOS amplia a página ao focar). */
const control =
  'min-h-12 w-full rounded-[var(--radius-campo)] border border-linha bg-superficie px-4 text-base text-tinta placeholder:text-tinta-suave/60 focus:border-petroleo';

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm font-semibold">{label}</span>
      {children}
      {hint ? <span className="mt-1.5 block text-sm text-tinta-suave">{hint}</span> : null}
    </label>
  );
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`${control} ${props.className ?? ''}`} />;
}

export function Select({ children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select {...props} className={`${control} pr-8 ${props.className ?? ''}`}>
      {children}
    </select>
  );
}
