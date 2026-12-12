/**
 * Marca oficial CactivIA — símbolo de pontos/nós em verde.
 *
 * Os pontos crescem da esquerda para a direita, ligados por uma linha,
 * até um ponto final maior. Nunca cacto, nunca âmbar no logotipo (o
 * âmbar é só para sinais de atenção/retorno).
 *
 * O símbolo herda a cor do texto do pai (currentColor). Em <Brand>, usa
 * o destaque do tema (--color-petroleo: #0f7b5f no claro, menta
 * #3ecf9f no escuro); com tone="claro" (sobre painel escuro nos dois
 * temas, ex.: telas de autenticação), símbolo e "IA" ficam no menta
 * oficial e "Cactiv" em branco.
 *
 * O símbolo é largo (viewBox 64x24): quem dimensiona deve respeitar a
 * proporção (ex.: h-6 w-16), não forçar quadrado.
 */
export function BrandMark({ className = 'h-6 w-16' }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 24" className={className} aria-hidden="true">
      <path
        d="M6 12h44"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <circle cx="6" cy="12" r="2.2" fill="currentColor" />
      <circle cx="17" cy="12" r="2.8" fill="currentColor" />
      <circle cx="28" cy="12" r="3.4" fill="currentColor" />
      <circle cx="39" cy="12" r="4.2" fill="currentColor" />
      <circle cx="53" cy="12" r="5.5" fill="currentColor" />
    </svg>
  );
}

/** Wordmark: "Cactiv" na cor do texto + "IA" no destaque. */
export function Brand({ tone = 'tinta' }: { tone?: 'tinta' | 'claro' }) {
  const destaque = tone === 'claro' ? 'text-[#3ecf9f]' : 'text-petroleo';
  const cactiv = tone === 'claro' ? 'text-white' : 'text-tinta';
  return (
    <span className={`inline-flex items-center gap-2 ${destaque}`}>
      <BrandMark className="h-6 w-16" />
      <span className="text-[1.05rem] font-bold">
        <span className={cactiv}>Cactiv</span>
        <span>IA</span>
      </span>
    </span>
  );
}
