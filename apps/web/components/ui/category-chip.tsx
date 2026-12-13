import type { ReactNode } from 'react';
import type { Category } from '../../lib/ui/category';

export type { Category };

/**
 * Categorias de status/ação da mistura v2: cada uma identificada por
 * cor + ícone + texto (nunca só cor), com contraste >= 4.5:1 nos dois
 * temas (tokens --color-cat-* em globals.css, travados por teste).
 */
export const CATEGORY_CLASSES: Record<Category, string> = {
  alta: 'bg-cat-alta-fundo text-cat-alta-texto',
  pronto: 'bg-cat-pronto-fundo text-cat-pronto-texto',
  recente: 'bg-cat-recente-fundo text-cat-recente-texto',
  aguardando: 'bg-cat-aguardando-fundo text-cat-aguardando-texto',
  erro: 'bg-cat-erro-fundo text-cat-erro-texto',
};

const iconProps = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2.2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
  className: 'h-4 w-4 shrink-0',
} as const;

export const CATEGORY_ICONS: Record<Category, ReactNode> = {
  alta: (
    <svg {...iconProps}>
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </svg>
  ),
  pronto: (
    <svg {...iconProps}>
      <path d="m4.5 12.5 5 5 10-11" />
    </svg>
  ),
  recente: (
    <svg {...iconProps}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </svg>
  ),
  aguardando: (
    <svg {...iconProps}>
      <path d="M12 4v8" />
      <circle cx="12" cy="16.5" r="0.5" fill="currentColor" />
      <circle cx="12" cy="12" r="8.5" />
    </svg>
  ),
  erro: (
    <svg {...iconProps}>
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  ),
};

/**
 * Chip de status em pílula: ícone da categoria + texto do status.
 * O texto é quem comunica o estado; a cor e o ícone só reforçam.
 */
export function StatusChip({ category, children }: { category: Category; children: ReactNode }) {
  return (
    <span
      className={`inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-rotulo font-bold whitespace-nowrap ${CATEGORY_CLASSES[category]}`}
    >
      {CATEGORY_ICONS[category]}
      {children}
    </span>
  );
}
