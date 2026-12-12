'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { THEME_STORAGE_KEY, type Tema } from '../../lib/theme';

const ThemeContext = createContext<{ tema: Tema; setTema: (tema: Tema) => void } | null>(null);

/**
 * Lê o tema que o script anti-flash já marcou em <html> (lib/theme.ts).
 * No servidor não há `document` e o valor inicial é 'light'; no cliente,
 * o inicializador preguiçoso lê o atributo na hidratação.
 */
function lerTemaInicial(): Tema {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [tema, setTemaState] = useState<Tema>(lerTemaInicial);

  const setTema = useCallback((proximo: Tema) => {
    setTemaState(proximo);
    document.documentElement.setAttribute('data-theme', proximo);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, proximo);
    } catch {
      // Sem armazenamento disponível: o tema vale só nesta visita.
    }
  }, []);

  // Reconcilia com o atributo real do documento (caso o script tenha
  // rodado depois da primeira renderização).
  useEffect(() => {
    setTemaState(lerTemaInicial());
  }, []);

  return <ThemeContext.Provider value={{ tema, setTema }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme só pode ser usado dentro de <ThemeProvider>.');
  return ctx;
}
