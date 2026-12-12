import { describe, expect, it } from 'vitest';
import {
  INITIAL_THEME_STATE,
  isTema,
  reconcileThemeState,
  resolveInitialTheme,
  themeFromDataAttribute,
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

describe('theme: hidratação do seletor (regressão PR #31)', () => {
  it('estado inicial é determinístico e igual ao do servidor', () => {
    // Servidor e primeira renderização do cliente partem do mesmo
    // valor: nenhum dos dois lê o document para inicializar.
    expect(INITIAL_THEME_STATE).toBe('light');
  });

  it('reconciliação pós-hidratação adota o escuro marcado no <html>', () => {
    // Script anti-flash marcou dark antes da pintura; o estado inicial
    // é light, então a reconciliação MUDA o estado e o React
    // re-renderiza o seletor com Escuro ativo (antes, inicializar
    // lendo o document divergia do HTML do servidor e o atributo
    // errado permanecia).
    const reconciliado = reconcileThemeState('dark');
    expect(reconciliado).toBe('dark');
    expect(reconciliado).not.toBe(INITIAL_THEME_STATE);
  });

  it('reconciliação mantém o claro e trata atributo ausente/inválido como claro', () => {
    expect(reconcileThemeState('light')).toBe('light');
    expect(reconcileThemeState(null)).toBe('light');
    expect(reconcileThemeState(undefined)).toBe('light');
    expect(themeFromDataAttribute('azul')).toBe('light');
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
