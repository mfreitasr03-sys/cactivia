/**
 * Orientação do Início conforme o estado real da organização (resíduo
 * pós-teste da demo): sem dados, os passos de começo; com dados, o próximo
 * passo real — nunca o texto genérico de começo para quem já importou.
 */
export function homeGuidance(summary: {
  contactTotal: number;
  listCount: number;
  hasCalculatedList: boolean;
}): string {
  if (summary.contactTotal === 0)
    return 'Importe a base, confira o diagnóstico e monte a lista de reativação: quem pode ser abordado aparece primeiro, com o motivo — e quem não pode, também com o motivo. Nada é enviado a partir das listas.';
  if (!summary.hasCalculatedList)
    return summary.listCount > 0
      ? 'Sua base já está importada. Calcule a lista de reativação para ver quem pode ser abordado, em que ordem e por quê. Nada é enviado a partir das listas.'
      : 'Sua base já está importada. Monte a lista de reativação para ver quem pode ser abordado, em que ordem e por quê. Nada é enviado a partir das listas.';
  return 'Sua lista de reativação está calculada: quem pode ser abordado aparece primeiro, com o motivo — e quem não pode, também com o motivo. Recalcule quando a base mudar. Nada é enviado a partir das listas.';
}

/**
 * Estado do número-herói do Início (mistura v2), só com dados reais:
 * - 'prontos': há lista calculada — o herói é quem pode ser abordado;
 * - 'sem-lista': há contatos, falta montar/calcular a lista — o herói
 *   é o total da base, sem prometer abordáveis;
 * - 'vazio': nada importado ainda — o herói convida a importar.
 */
export type HomeHeroState = 'prontos' | 'sem-lista' | 'vazio';

export function homeHeroState(summary: {
  contactTotal: number;
  hasCalculatedList: boolean;
}): HomeHeroState {
  if (summary.hasCalculatedList) return 'prontos';
  return summary.contactTotal > 0 ? 'sem-lista' : 'vazio';
}
