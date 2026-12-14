/**
 * Apresentação da lista de reativação (Etapa 2.9): traduções de códigos
 * estáveis para linguagem simples. Código desconhecido é exibido como veio
 * — nunca inventar tradução, motivo nem promessa de resultado. A nota é
 * ordenação explicada, não probabilidade de resposta.
 */

export const CANDIDATE_STATE_LABELS: Record<string, string> = {
  eligible: 'Pode abordar',
  blocked: 'Bloqueado',
  ineligible: 'Não pode abordar',
  unknown: 'Não foi possível confirmar',
};

export const STRATEGY_LABELS: Record<string, string> = {
  contextual: 'Abordagem com contexto',
  partial_contextual: 'Abordagem com contexto parcial',
  neutral: 'Abordagem neutra',
};

export const FACTOR_LABELS: Record<string, string> = {
  completeness: 'Completude do cadastro',
  context: 'Contexto de follow-ups',
  followup_age: 'Tempo desde o último follow-up',
  // Fatores da priority@1: listas já calculadas seguem legíveis até recalcular.
  recency: 'Recência da última interação',
  stage: 'Estágio alcançado',
  value: 'Valor da oportunidade',
  purchase_recency: 'Tempo desde a última compra',
  sufficiency: 'Suficiência do contexto',
};

const FACTOR_DETAIL_LABELS: Record<string, string> = {
  completeness_high: 'Cadastro completo (nome, empresa e canais)',
  completeness_medium: 'Cadastro parcialmente completo',
  completeness_low: 'Cadastro com poucos dados',
  context_high: 'Contexto de follow-ups rico',
  context_medium: 'Contexto de follow-ups parcial',
  context_low: 'Pouco contexto de follow-ups',
  followup_0_7d: 'Follow-up na última semana',
  followup_8_30d: 'Sem follow-up há 1–4 semanas',
  followup_31_90d: 'Sem follow-up há 1–3 meses',
  followup_91_180d: 'Sem follow-up há 3–6 meses',
  followup_over_180d: 'Sem follow-up há mais de 6 meses',
  followup_absent: 'Sem follow-up registrado',
  recency_0_7d: 'Interagiu na última semana',
  recency_8_30d: 'Interagiu no último mês',
  recency_31_90d: 'Interagiu há 1–3 meses',
  recency_91_180d: 'Interagiu há 3–6 meses',
  recency_181_365d: 'Interagiu há 6–12 meses',
  recency_over_365d: 'Interagiu há mais de 1 ano',
  recency_absent: 'Sem registro de última interação',
  stage_proposal: 'Chegou a receber proposta',
  stage_negotiating: 'Estava em negociação',
  stage_customer_inactive: 'Cliente sem comprar há um tempo',
  stage_contacted: 'Houve contato, sem avanço registrado',
  stage_lost: 'Oportunidade perdida registrada',
  stage_customer_active: 'Cliente ativo',
  stage_new: 'Ainda sem contato registrado',
  stage_won: 'Oportunidade ganha registrada',
  stage_unknown: 'Estágio não identificado',
  value_top_10pct: 'Valor entre os 10% maiores da lista',
  value_top_25pct: 'Valor entre os 25% maiores da lista',
  value_top_50pct: 'Valor na metade maior da lista',
  value_top_75pct: 'Valor registrado na lista',
  value_present: 'Valor registrado na lista',
  value_absent: 'Sem valor comparável registrado',
  purchase_0_180d: 'Comprou nos últimos 6 meses',
  purchase_181_365d: 'Comprou há 6–12 meses',
  purchase_366_730d: 'Comprou há 1–2 anos',
  purchase_over_730d: 'Comprou há mais de 2 anos',
  purchase_absent: 'Sem compra registrada',
  sufficiency_sufficient: 'Contexto suficiente',
  sufficiency_partial: 'Contexto parcial',
  sufficiency_insufficient: 'Contexto insuficiente',
};

/** Detalhe do fator em frase simples; moeda do valor vem após ':' no código. */
export function factorDetailLabel(detail: string): string {
  const [code, currency] = detail.split(':');
  const label = FACTOR_DETAIL_LABELS[code!] ?? detail;
  return currency ? `${label} (${currency})` : label;
}

/**
 * Linha de motivo principal do item: o fator de maior peso em frase simples.
 * Sem fatores (não elegível), null — quem chama mostra o motivo de
 * elegibilidade, nunca uma nota inventada.
 */
export function mainReasonLabel(
  factors: { code: string; points: number; detail: string }[] | null,
): string | null {
  if (!factors || factors.length === 0) return null;
  const best = [...factors].sort((a, b) => b.points - a.points)[0]!;
  if (best.points <= 0) return 'Sem sinais registrados para priorizar';
  return factorDetailLabel(best.detail);
}

export const UNKNOWN_FIELD_LABELS: Record<string, string> = {
  product_interest: 'Produto de interesse',
  loss_reason: 'Motivo da perda',
  proposal_or_purchase: 'Proposta ou compra',
  last_interaction_content: 'Conteúdo da última interação',
  owner: 'Responsável comercial',
  company: 'Empresa',
  deal_stage: 'Estágio da oportunidade',
};

export const FACT_KIND_LABELS: Record<string, string> = {
  last_interaction: 'Última interação',
  product_interest: 'Produto de interesse',
  proposal_sent: 'Proposta',
  loss_reason: 'Motivo da perda',
  purchase: 'Compra',
  meeting: 'Reunião',
  owner: 'Responsável',
  company: 'Empresa',
  stage: 'Estágio',
};
