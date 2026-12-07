/** Marca: um arco que volta ao ponto de partida; o ponto âmbar é o cliente que retorna. */
export function BrandMark({
  className = 'h-7 w-7',
  accent = true,
}: {
  className?: string;
  accent?: boolean;
}) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <path
        d="M24.5 9.5A11 11 0 1 0 27 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
      />
      <path
        d="M19.5 9.5h5.5V4"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {accent ? <circle cx="16" cy="16" r="3.2" fill="var(--color-ambar)" /> : null}
    </svg>
  );
}

export function Brand({ tone = 'tinta' }: { tone?: 'tinta' | 'claro' }) {
  const color = tone === 'claro' ? 'text-white' : 'text-petroleo';
  return (
    <span className={`inline-flex items-center gap-2 ${color}`}>
      <BrandMark />
      <span className="text-[1.05rem] font-bold tracking-[0.08em]">CACTIVIA</span>
    </span>
  );
}
