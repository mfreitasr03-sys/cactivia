import { describe, expect, it } from 'vitest';
import {
  isTema,
  resolveInitialTheme,
  themeScript,
  THEME_STORAGE_KEY,
  TEMA_LABELS,
} from '../lib/theme';

describe('theme: tema inicial', () => {
  it('preferência salva válida manda, independente do sistema', () => {
    expect(resolveInitialTheme('dark', false)).toBe('dark');
    expect(resolveInitialTheme('light', true)).toBe('light');
  });

  it('primeira visita (sem preferência) segue o sistema', () => {
    expect(resolveInitialTheme(null, true)).toBe('dark');
    expect(resolveInitialTheme(null, false)).toBe('light');
    expect(resolveInitialTheme(undefined, true)).toBe('dark');
  });

  it('valor salvo corrompido cai para o sistema', () => {
    expect(resolveInitialTheme('azul', true)).toBe('dark');
    expect(resolveInitialTheme('', false)).toBe('light');
  });

  it('isTema só aceita light/dark', () => {
    expect(isTema('light')).toBe(true);
    expect(isTema('dark')).toBe(true);
    expect(isTema('claro')).toBe(false);
    expect(isTema(null)).toBe(false);
  });
});

describe('theme: script anti-flash', () => {
  it('lê a mesma chave persistida e marca data-theme antes da pintura', () => {
    expect(THEME_STORAGE_KEY).toBe('cactivia-tema');
    expect(themeScript).toContain(`localStorage.getItem('${THEME_STORAGE_KEY}')`);
    expect(themeScript).toContain("setAttribute('data-theme'");
    expect(themeScript).toContain('prefers-color-scheme: dark');
  });

  it('rótulos do seletor em pt-BR', () => {
    expect(TEMA_LABELS).toEqual({ light: 'Claro', dark: 'Escuro' });
  });
});
