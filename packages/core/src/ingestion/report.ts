import { WHITELIST_FIELDS } from './catalog';
import type { ResolvedMapping } from './mapping';
import type { CanonicalCandidate } from './types';

/**
 * Neutraliza fórmulas em células de relatórios exportados (§4.4 de security.md):
 * valores iniciados por `=`, `+`, `-`, `@`, tab ou CR recebem apóstrofo inicial.
 */
export function neutralizeCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

export type Limitation =
  | 'no_permission_evidence'
  | 'no_history_fields'
  | 'no_reference_date'
  | 'no_external_id'
  | 'sensitive_alert_ignored'
  | 'restricted_columns_present'
  | 'columns_discarded_whitelist';

export interface CoverageReport {
  rows: number;
  byStatus: Record<CanonicalCandidate['status'], number>;
  /** linhas com valor aceito por campo canônico mapeado */
  filled: Record<string, number>;
  /** campos do catálogo não mapeados */
  missingFields: string[];
  /** Só nomes: colunas `ignored` não têm conteúdo em nenhum relatório. */
  ignoredColumns: string[];
  /** Colunas descartadas pela lista branca na fronteira (só nomes/motivo). */
  discardedColumns: { column: string; field: string | null; reason: string }[];
  alerts: { sensitive: string[]; restricted: string[] };
  issues: Record<string, number>;
  assumptions: Record<string, number>;
  dateRange: Record<string, { min: string; max: string }>;
  limitations: Limitation[];
}

const DATE_PATHS: Record<string, (c: CanonicalCandidate) => (string | null | undefined)[]> = {
  last_interaction_at: (c) => (c.kind === 'contacts' ? [c.contact.lastInteractionAt] : []),
  deal_opened_at: (c) => (c.kind === 'contacts' ? [c.contact.deal?.openedAt] : []),
  deal_closed_at: (c) => (c.kind === 'contacts' ? [c.contact.deal?.closedAt] : []),
  occurred_at: (c) => (c.kind === 'activities' ? [c.activity?.occurredAt] : []),
};

/**
 * A10 — diagnóstico do material recebido (função pura; exibição no PR 2.6). Informa o
 * que veio, o que falta e as limitações, sem transformar ausência em autorização.
 */
export class CoverageAccumulator {
  private readonly r: CoverageReport;
  constructor(private readonly m: ResolvedMapping) {
    this.r = {
      rows: 0,
      byStatus: { valid: 0, invalid: 0, skipped: 0, duplicate_in_file: 0, conflict: 0 },
      filled: {},
      missingFields: WHITELIST_FIELDS[m.kind].filter((f) => !m.fieldColumn.has(f)),
      ignoredColumns: m.ignoredColumns,
      discardedColumns: m.discardedColumns,
      alerts: m.alerts,
      issues: {},
      assumptions: {},
      dateRange: {},
      limitations: [],
    };
  }

  add(c: CanonicalCandidate): void {
    this.r.rows++;
    this.r.byStatus[c.status]++;
    for (const i of c.issues) this.r.issues[i.code] = (this.r.issues[i.code] ?? 0) + 1;
    for (const a of c.assumptions)
      this.r.assumptions[a.kind] = (this.r.assumptions[a.kind] ?? 0) + 1;
    const rejected = new Set(c.issues.filter((i) => i.field).map((i) => i.field));
    for (const [field, column] of this.m.fieldColumn) {
      const v = c.raw[column];
      if (v !== undefined && v.trim() !== '' && !rejected.has(field))
        this.r.filled[field] = (this.r.filled[field] ?? 0) + 1;
    }
    for (const [field, get] of Object.entries(DATE_PATHS)) {
      for (const d of get(c)) {
        if (!d) continue;
        const cur = this.r.dateRange[field];
        if (!cur) this.r.dateRange[field] = { min: d, max: d };
        else {
          if (d < cur.min) cur.min = d;
          if (d > cur.max) cur.max = d;
        }
      }
    }
  }

  report(): CoverageReport {
    const has = (f: string) => this.m.fieldColumn.has(f);
    const L: Limitation[] = [];
    if (this.m.kind === 'contacts') {
      // Sem evidência, os contatos entram sem permissão: podem ser analisados, não contatados.
      if (
        ![
          'permission_purpose',
          'permission_legal_basis',
          'permission_captured_at',
          'permission_evidence',
        ].every(has)
      ) {
        L.push('no_permission_evidence');
      }
      if (!has('last_interaction_at')) {
        L.push('no_history_fields');
      }
      if (!has('external_id')) L.push('no_external_id');
    } else if (!has('activity_external_id')) L.push('no_external_id');
    if (!has('updated_at')) L.push('no_reference_date');
    if (this.m.alerts.sensitive.length) L.push('sensitive_alert_ignored');
    if (this.m.discardedColumns.length) L.push('columns_discarded_whitelist');
    return { ...this.r, limitations: L };
  }
}
