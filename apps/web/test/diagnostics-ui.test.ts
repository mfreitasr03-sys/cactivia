import { describe, expect, it } from 'vitest';
import {
  acceptanceRate,
  diagnosticView,
  fieldLabel,
  limitationMessages,
  permissionsExplanation,
  isJobNotFoundError,
  distinctIssueCodes,
  issueInfo,
  issueShortLabel,
  showsFinalDiagnostic,
} from '../lib/diagnostics-ui';

describe('diagnostics-ui: catálogo de problemas', () => {
  it('classifica problemas de arquivo, validação e processamento', () => {
    expect(issueInfo('column_count_mismatch').category).toBe('arquivo');
    expect(issueInfo('invalid_email').category).toBe('validacao');
    expect(issueInfo('identity_conflict').category).toBe('processamento');
  });

  it('código desconhecido usa mensagem genérica, sem detalhe interno', () => {
    const info = issueInfo('codigo_interno_qualquer');
    expect(info.message).not.toContain('codigo_interno_qualquer');
    expect(info.guidance.length).toBeGreaterThan(0);
  });

  it('evidência incompleta não trata ausência de contato como falta de autorização', () => {
    const info = issueInfo('permission_evidence_incomplete');
    expect(info.guidance).toContain('não há autorização de contato');
  });
});

describe('diagnostics-ui: estados e aproveitamento', () => {
  it('diagnóstico final só com processamento encerrado', () => {
    expect(diagnosticView('uploading', 0)).toBe('processing');
    expect(diagnosticView('queued', 0)).toBe('processing');
    expect(diagnosticView('processing', 0)).toBe('processing');
    expect(diagnosticView('completed', 0)).toBe('available-clean');
    expect(diagnosticView('completed', 3)).toBe('available-with-problems');
    expect(diagnosticView('failed', 0)).toBe('failed');
    expect(diagnosticView('canceled', 0)).toBe('canceled');
  });

  it('aproveitamento usa apenas os totais persistidos', () => {
    expect(acceptanceRate(null)).toBeNull();
    expect(acceptanceRate({ committed: 0, totalRows: 0 })).toBeNull();
    expect(acceptanceRate({ committed: 3, totalRows: 4 })).toBe(75);
    expect(acceptanceRate({ committed: 1, totalRows: 3 })).toBe(33.3);
  });
});

describe('diagnostics-ui: apresentação do diagnóstico final', () => {
  it('em processamento, mesmo com problemas já gravados, nada de diagnóstico final', () => {
    // Linhas podem já existir no staging durante o processamento; a decisão
    // de apresentação continua sendo "só o estado", nunca o agregado.
    const view = diagnosticView('processing', 7);
    expect(view).toBe('processing');
    expect(showsFinalDiagnostic(view)).toBe(false);
    expect(showsFinalDiagnostic(diagnosticView('queued', 3))).toBe(false);
    expect(showsFinalDiagnostic(diagnosticView('uploading', 1))).toBe(false);
  });

  it('concluído apresenta; falho e cancelado têm representação própria', () => {
    expect(showsFinalDiagnostic(diagnosticView('completed', 0))).toBe(true);
    expect(showsFinalDiagnostic(diagnosticView('completed', 2))).toBe(true);
    expect(showsFinalDiagnostic(diagnosticView('failed', 0))).toBe(false);
    expect(showsFinalDiagnostic(diagnosticView('canceled', 0))).toBe(false);
  });

  it('job_not_found é recurso ausente; erro operacional não é convertido', () => {
    const notFound = new Error('imports: job_not_found');
    notFound.name = 'ImportError';
    (notFound as { code?: string }).code = 'job_not_found';
    expect(isJobNotFoundError(notFound)).toBe(true);

    const otherDomain = new Error('imports: concurrent_modification');
    otherDomain.name = 'ImportError';
    (otherDomain as { code?: string }).code = 'concurrent_modification';
    expect(isJobNotFoundError(otherDomain)).toBe(false);

    expect(isJobNotFoundError(new Error('ECONNREFUSED'))).toBe(false);
    expect(isJobNotFoundError(new Error('job_not_found'))).toBe(false);
    expect(isJobNotFoundError(null)).toBe(false);
  });
});

describe('diagnostics-ui: leitura pós-teste da demo', () => {
  it('limitações não se repetem e códigos conhecidos têm mensagem própria', () => {
    const messages = limitationMessages([
      'no_external_id',
      'no_reference_date',
      'no_external_id',
      'codigo_desconhecido_a',
      'codigo_desconhecido_b',
    ]);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toContain('identificador externo');
    expect(messages[1]).toContain('data de referência');
  });

  it('campo em linguagem simples e conta de permissões explicada', () => {
    expect(fieldLabel('phone')).toBe('telefone');
    expect(fieldLabel('whatsapp')).toBe('WhatsApp');
    expect(fieldLabel(null)).toBe('—');
    expect(permissionsExplanation(42)).toContain('42');
    expect(permissionsExplanation(42)).toContain('por canal e finalidade');
    expect(issueInfo('invalid_phone').guidance).toContain('WhatsApp');
  });
});

describe('diagnostics-ui: linhas enxutas (resíduo demo)', () => {
  it('rótulo curto é a primeira cláusula, sem a explicação completa', () => {
    expect(issueShortLabel('invalid_phone')).toBe('telefone em formato inválido neste campo');
    expect(issueShortLabel('invalid_phone')).not.toContain('descartado');
  });

  it('códigos distintos uma vez só, na ordem de aparição', () => {
    const rows = Array.from({ length: 24 }, () => ({
      issues: [{ code: 'invalid_phone' }],
    }));
    rows.push({ issues: [{ code: 'invalid_email' }, { code: 'invalid_phone' }] });
    expect(distinctIssueCodes(rows)).toEqual(['invalid_phone', 'invalid_email']);
    expect(distinctIssueCodes([])).toEqual([]);
  });
});
