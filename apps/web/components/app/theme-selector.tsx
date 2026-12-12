'use client';

import { TEMA_LABELS, type Tema } from '../../lib/theme';
import { useTheme } from './theme-provider';

/**
 * Seletor de tema: segmentado Claro/Escuro, sincronizado com o
 * ThemeProvider. A escolha persiste (localStorage 'cactivia-tema');
 * na primeira visita o produto segue o sistema. Aparece compacto no
 * cabeçalho do celular e completo na navegação lateral do computador.
 */
export function ThemeSelector({ compact = false }: { compact?: boolean }) {
  const { tema, setTema } = useTheme();
  const opcoes: Tema[] = ['light', 'dark'];
  return (
    <div
      role="group"
      aria-label="Tema"
      className="inline-flex shrink-0 rounded-full border border-linha bg-superficie p-0.5"
    >
      {opcoes.map((opcao) => {
        const ativo = tema === opcao;
        return (
          <button
            key={opcao}
            type="button"
            aria-pressed={ativo}
            onClick={() => setTema(opcao)}
            className={`rounded-full font-semibold transition-colors ${
              compact ? 'min-h-11 px-2.5 text-xs' : 'min-h-10 px-3.5 text-sm'
            } ${ativo ? 'bg-petroleo text-sobre-acento' : 'text-tinta-suave hover:text-tinta'}`}
          >
            {TEMA_LABELS[opcao]}
          </button>
        );
      })}
    </div>
  );
}
