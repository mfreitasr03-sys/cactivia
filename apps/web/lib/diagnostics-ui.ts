/**
 * Catálogo de problemas do diagnóstico A10 (PR 2.6b): traduz os códigos
 * estáveis persistidos pela ingestão/consolidação em mensagens de negócio,
 * categoria e orientação de correção. Código desconhecido cai numa mensagem
 * genérica — nunca expõe detalhe interno, valor ou stack.
 */

export type IssueCategory = 'arquivo' | 'validacao' | 'processamento';

export const CATEGORY_LABELS: Record<IssueCategory, string> = {
  arquivo: 'Problemas no arquivo',
  validacao: 'Problemas de validação',
  processamento: 'Problemas de processamento',
};

interface IssueInfo {
  category: IssueCategory;
  message: string;
  guidance: string;
}

const CATALOG: Record<string, IssueInfo> = {
  column_count_mismatch: {
    category: 'arquivo',
    message: 'A linha tem um número de colunas diferente do cabeçalho.',
    guidance: 'Verifique delimitadores e aspas na linha indicada e reexporte o arquivo.',
  },
  record_too_large: {
    category: 'arquivo',
    message: 'O registro excede o tamanho máximo por linha.',
    guidance: 'Reduza o conteúdo da linha (textos muito longos) e importe novamente.',
  },
  empty_row: {
    category: 'arquivo',
    message: 'Linha vazia no arquivo.',
    guidance: 'Linhas vazias são ignoradas; nenhuma ação é necessária.',
  },
  invalid_email: {
    category: 'validacao',
    message: 'E-mail em formato inválido; o valor foi descartado.',
    guidance: 'Corrija o e-mail na origem. Sem e-mail válido, esse canal não fica disponível.',
  },
  invalid_phone: {
    category: 'validacao',
    message: 'Telefone em formato inválido neste campo; só este valor foi descartado.',
    guidance:
      'Use DDD + número, preferencialmente com o código do país (55). Se o arquivo também traz WhatsApp em outra coluna, esse canal continua valendo — o descarte é só do campo de telefone.',
  },
  invalid_date: {
    category: 'validacao',
    message: 'Data em formato não reconhecido; o valor foi descartado.',
    guidance: 'Padronize as datas do arquivo (dia/mês/ano) antes de importar.',
  },
  invalid_cnpj: {
    category: 'validacao',
    message: 'CNPJ inválido; o valor foi descartado.',
    guidance: 'Confira os dígitos do CNPJ na origem.',
  },
  invalid_amount: {
    category: 'validacao',
    message: 'Valor monetário em formato não reconhecido; o valor foi descartado.',
    guidance: 'Use valores numéricos com separador decimal consistente.',
  },
  invalid_currency: {
    category: 'validacao',
    message: 'Moeda não reconhecida; o valor foi descartado.',
    guidance: 'Informe a moeda em código ISO (ex.: BRL) ou deixe o campo vazio.',
  },
  amount_out_of_range: {
    category: 'validacao',
    message: 'Valor monetário fora da faixa aceita; o valor foi descartado.',
    guidance: 'Confira se o valor não foi exportado em centavos por engano.',
  },
  field_too_long: {
    category: 'validacao',
    message: 'Texto mais longo que o máximo do campo; o valor foi descartado.',
    guidance: 'Encurte o texto na origem.',
  },
  identity_missing: {
    category: 'validacao',
    message: 'Registro sem nenhuma identificação (sem referência externa, e-mail ou telefone).',
    guidance: 'Inclua ao menos uma identificação por registro para que ele possa ser importado.',
  },
  occurred_at_missing: {
    category: 'validacao',
    message: 'Atividade sem data de ocorrência.',
    guidance: 'Inclua a data em que cada atividade aconteceu.',
  },
  universe_missing: {
    category: 'validacao',
    message: 'Registro sem indicação de universo (cliente ou lead).',
    guidance: 'Preencha o universo de cada registro na origem.',
  },
  universe_unrecognized: {
    category: 'validacao',
    message: 'Universo não reconhecido.',
    guidance: 'Use os valores esperados para cliente/lead conforme o mapeamento.',
  },
  permission_evidence_incomplete: {
    category: 'validacao',
    message:
      'Evidência de permissão incompleta (finalidade, base legal, data ou evidência faltando).',
    guidance:
      'Complete os quatro dados da evidência para que a permissão possa ser registrada. Sem evidência completa, não há autorização de contato — e a ausência de telefone ou e-mail, por si só, não é o problema.',
  },
  identity_conflict: {
    category: 'processamento',
    message: 'A identificação do registro aponta para mais de um contato já existente.',
    guidance: 'Revise a base na origem: o mesmo registro não pode pertencer a dois contatos.',
  },
  identity_conflict_in_file: {
    category: 'processamento',
    message: 'Duas linhas do mesmo arquivo disputam a mesma identificação.',
    guidance: 'Unifique as linhas duplicadas na origem e importe novamente.',
  },
  contact_not_found: {
    category: 'processamento',
    message: 'Atividade sem contato correspondente na base importada.',
    guidance: 'Importe primeiro os contatos (arquivo de contatos) e depois as atividades.',
  },
  mapping_not_found: {
    category: 'processamento',
    message: 'Referência a um mapeamento inexistente.',
    guidance: 'Confira o perfil de mapeamento usado na importação.',
  },
};

const FALLBACK: IssueInfo = {
  category: 'processamento',
  message: 'Problema registrado durante o processamento desta linha.',
  guidance: 'Se o problema persistir, fale com o suporte informando o número da linha.',
};

/**
 * Rótulo curto do problema para a linha enxuta do diagnóstico: primeira
 * cláusula da mensagem, sem a explicação completa (que aparece uma vez só
 * no topo do bloco de linhas).
 */
export function issueShortLabel(code: string): string {
  const message = issueInfo(code).message;
  const short = message.split(/[;.]/)[0]?.trim() ?? message;
  return short.charAt(0).toLowerCase() + short.slice(1);
}

/** Códigos distintos presentes nas linhas exibidas, na ordem de aparição. */
export function distinctIssueCodes(
  rows: readonly { issues: readonly { code: string }[] }[],
): string[] {
  const seen: string[] = [];
  for (const row of rows)
    for (const issue of row.issues) if (!seen.includes(issue.code)) seen.push(issue.code);
  return seen;
}

export function issueInfo(code: string): IssueInfo {
  return CATALOG[code] ?? FALLBACK;
}

/** Estados da tela de diagnóstico, derivados do estado real do job. */
export type DiagnosticView =
  'processing' | 'available-clean' | 'available-with-problems' | 'failed' | 'canceled';

export function diagnosticView(status: string, problemCount: number): DiagnosticView {
  if (status === 'completed')
    return problemCount > 0 ? 'available-with-problems' : 'available-clean';
  if (status === 'failed') return 'failed';
  if (status === 'canceled') return 'canceled';
  return 'processing';
}

/** Percentual de aproveitamento: só faz sentido com desfecho (stats). */
export function acceptanceRate(
  stats: { committed: number; totalRows: number } | null,
): number | null {
  if (!stats || stats.totalRows <= 0) return null;
  return Math.round((stats.committed / stats.totalRows) * 1000) / 10;
}

export const ROW_STATUS_LABELS: Record<string, string> = {
  pending: 'Pendente',
  committed: 'Importada',
  skipped: 'Ignorada (vazia)',
  invalid: 'Rejeitada (inválida)',
  conflict: 'Rejeitada (conflito)',
  duplicate_in_file: 'Duplicada no arquivo',
};

/**
 * O diagnóstico final (resumo, limitações, agregados e linhas) só é
 * apresentado com o processamento encerrado com sucesso. Em processamento,
 * falha ou cancelamento, a tela mostra apenas a representação do próprio
 * estado — nenhuma estatística parcial vira diagnóstico definitivo.
 */
export function showsFinalDiagnostic(view: DiagnosticView): boolean {
  return view === 'available-clean' || view === 'available-with-problems';
}

/**
 * Distingue "importação inexistente nesta organização" de falha operacional:
 * só o ImportError de domínio com código job_not_found é recurso ausente;
 * qualquer outro erro (banco, conexão, serviço) é falha e deve subir para o
 * tratamento de erros da aplicação — nunca virar "não encontrado".
 */
export function isJobNotFoundError(e: unknown): boolean {
  return (
    e instanceof Error &&
    e.name === 'ImportError' &&
    (e as { code?: unknown }).code === 'job_not_found'
  );
}

/** Rótulo do campo do arquivo em linguagem simples. */
export const FIELD_LABELS: Record<string, string> = {
  phone: 'telefone',
  phone_secondary: 'telefone 2',
  whatsapp: 'WhatsApp',
  email: 'e-mail',
  email_secondary: 'e-mail secundário',
  full_name: 'nome',
  company_name: 'empresa',
  deal_amount: 'valor do negócio',
  deal_currency: 'moeda do negócio',
  last_interaction_at: 'última interação',
  permission_evidence: 'evidência de permissão',
};

export function fieldLabel(field: string | null | undefined): string {
  if (!field) return '—';
  return FIELD_LABELS[field] ?? field;
}

/**
 * Limitações sem repetição: códigos duplicados e mensagens genéricas
 * repetidas viram uma ocorrência só na tela.
 */
export const LIMITATION_MESSAGES: Record<string, string> = {
  permission_blocked_by_revocation:
    'Algumas permissões não foram concedidas porque havia uma revogação vigente mais recente que a evidência apresentada.',
  occurred_at_assumed_tz:
    'Algumas datas de atividades não traziam fuso horário; o fuso da organização foi assumido e registrado.',
  no_external_id:
    'O arquivo não trazia identificador externo dos registros; a conferência de duplicados usou e-mail e telefone.',
  columns_discarded_whitelist:
    'Colunas fora da lista branca (nome, telefone, e-mail, empresa e contexto de follow-ups) não entraram nos registros importados e estão listadas no relatório de colunas ignoradas. O arquivo original enviado fica retido até o expurgo, 30 dias após a conclusão da importação (prazo provisório, PD-13), quando as partes do arquivo são apagadas.',
  no_reference_date:
    'O arquivo não trazia data de referência dos registros; em reimportações, a ordem de atualização pode ficar menos precisa.',
};

export function limitationMessages(codes: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const code of codes) {
    const message =
      LIMITATION_MESSAGES[code] ??
      'Uma limitação foi registrada durante o processamento desta importação.';
    if (!seen.has(message)) {
      seen.add(message);
      out.push(message);
    }
  }
  return out;
}

/**
 * Explicação da conta de permissões: a contagem é por canal × finalidade,
 * então pode passar do número de contatos — não é erro nem duplicação.
 */
export function permissionsExplanation(granted: number): string {
  return (
    `${granted} permissão(ões) concedida(s), contadas por canal e finalidade: ` +
    'um mesmo contato pode somar mais de uma (por exemplo, WhatsApp e e-mail), ' +
    'por isso o total pode passar do número de contatos.'
  );
}
