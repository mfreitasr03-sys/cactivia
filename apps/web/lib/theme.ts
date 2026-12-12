/**
 * Tema claro/escuro do produto (fatia F1) — lógica pura, sem DOM.
 *
 * Claro ou escuro é escolha do cliente: o seletor persiste a preferência
 * em localStorage ('cactivia-tema'); na primeira visita, sem preferência
 * salva, o produto segue o sistema do aparelho (prefers-color-scheme).
 *
 * `themeScript` é o script anti-flash do <head> do layout raiz: roda
 * antes da primeira pintura e marca <html data-theme="light|dark"> com a
 * mesma regra de `resolveInitialTheme`. As duas implementações precisam
 * continuar equivalentes — o teste de unidade cobre a regra pura e a
 * presença dos trechos essenciais do script.
 */

export const THEME_STORAGE_KEY = 'cactivia-tema';

export type Tema = 'light' | 'dark';

export const TEMA_LABELS: Record<Tema, string> = {
  light: 'Claro',
  dark: 'Escuro',
};

export function isTema(value: unknown): value is Tema {
  return value === 'light' || value === 'dark';
}

/**
 * Tema inicial: preferência salva válida manda; sem ela (primeira visita
 * ou valor corrompido), segue o sistema.
 */
export function resolveInitialTheme(saved: string | null | undefined, systemDark: boolean): Tema {
  if (isTema(saved)) return saved;
  return systemDark ? 'dark' : 'light';
}

export const themeScript = `(function(){try{var t=localStorage.getItem('${THEME_STORAGE_KEY}');if(t!=='light'&&t!=='dark'){t=window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';}document.documentElement.setAttribute('data-theme',t);}catch(e){document.documentElement.setAttribute('data-theme','light');}})();`;
