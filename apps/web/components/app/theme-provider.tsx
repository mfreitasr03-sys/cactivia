'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import {
  INITIAL_THEME_STATE,
  reconcileThemeState,
  THEME_STORAGE_KEY,
  type Tema,
} from '../../lib/theme';

const ThemeContext = createContext<{ tema: Tema; setTema: (tema: Tema) => void } | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  // Estado inicial determinístico (igual ao do servidor): ler o
  // `document` aqui divergiria do HTML renderizado no servidor quando
  // o tema real é o escuro, e o React não corrigiria o atributo
  // divergente do seletor após a hidratação. O visual não pisca porque
  // quem manda desde antes da pintura é o script anti-flash em
  // <html data-theme>; o efeito abaixo reconcilia o estado com esse
  // atributo e a mudança força o seletor a acompanhar.
  const [tema, setTemaState] = useState<Tema>(INITIAL_THEME_STATE);

  const setTema = useCallback((proximo: Tema) => {
    setTemaState(proximo);
    document.documentElement.setAttribute('data-theme', proximo);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, proximo);
    } catch {
      // Sem armazenamento disponível: o tema vale só nesta visita.
    }
  }, []);

  useEffect(() => {
    setTemaState(reconcileThemeState(document.documentElement.getAttribute('data-theme')));
  }, []);

  return <ThemeContext.Provider value={{ tema, setTema }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme só pode ser usado dentro de <ThemeProvider>.');
  return ctx;
}
