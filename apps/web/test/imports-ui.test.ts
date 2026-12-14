import { describe, expect, it } from 'vitest';
import {
  buildColumnMap,
  draftMapping,
  isTerminalStatus,
  parseHeaders,
  planParts,
  wizardFieldOptions,
  statusCategory,
  statusLabel,
  PART_BYTES,
} from '../lib/imports-ui';

describe('imports-ui: partes do upload', () => {
  it('arquivo vazio não tem partes; tamanhos quebram no limite da parte', () => {
    expect(planParts(0)).toEqual([]);
    expect(planParts(1)).toEqual([1]);
    expect(planParts(PART_BYTES)).toEqual([PART_BYTES]);
    expect(planParts(PART_BYTES + 5)).toEqual([PART_BYTES, 5]);
    expect(planParts(PART_BYTES * 2).length).toBe(2);
  });
});

describe('imports-ui: estados', () => {
  it('terminais param o polling; rótulos em pt-BR', () => {
    for (const s of ['completed', 'failed', 'canceled']) expect(isTerminalStatus(s)).toBe(true);
    for (const s of ['uploading', 'queued', 'processing']) expect(isTerminalStatus(s)).toBe(false);
    expect(statusLabel('completed')).toBe('Concluída');
    // Categoria visual v2 do chip (cor + ícone + texto).
    expect(statusCategory('completed')).toBe('pronto');
    expect(statusCategory('processing')).toBe('recente');
    expect(statusCategory('queued')).toBe('aguardando');
    expect(statusCategory('failed')).toBe('erro');
    expect(statusCategory('desconhecido')).toBe('aguardando');
    expect(statusLabel('processing')).toBe('Processando');
  });
});

describe('imports-ui: cabeçalhos e mapeamento', () => {
  it('detecta delimitador e lê os cabeçalhos', () => {
    expect(parseHeaders('nome;email;telefone\nAna;ana@x;123')).toEqual([
      'nome',
      'email',
      'telefone',
    ]);
    expect(parseHeaders('nome,email\nAna,ana@x')).toEqual(['nome', 'email']);
    expect(parseHeaders('')).toEqual([]);
  });

  it('opções do wizard são só a lista branca, sem negócio/valor/estágio', () => {
    const contacts = wizardFieldOptions('contacts');
    expect(contacts).toContain('full_name');
    expect(contacts).toContain('whatsapp');
    expect(contacts).toContain('company_name');
    for (const fora of [
      'deal_external_id',
      'deal_title',
      'deal_stage',
      'deal_status',
      'deal_amount',
      'deal_currency',
      'company_document',
      'company_segment',
      'lifecycle_stage',
    ]) {
      expect(contacts).not.toContain(fora);
    }
    const activities = wizardFieldOptions('activities');
    expect(activities).toContain('summary');
    expect(activities).not.toContain('deal_external_id');
  });

  it('rascunho usa as sugestões da ingestão e o mapa final tem o formato v1', () => {
    const headers = ['nome', 'email', 'obs'];
    const draft = draftMapping('contacts', headers);
    expect(draft.fieldByHeader['nome']).toBe('full_name');
    expect(draft.fieldByHeader['email']).toBe('email');
    expect(draft.classByHeader['obs']).toBe('ignored');
    const map = buildColumnMap(headers, draft);
    expect(map.version).toBe(1);
    expect(map.fields).toEqual({ full_name: 'nome', email: 'email' });
    expect(map.columns).toEqual({ nome: 'standard', email: 'standard', obs: 'ignored' });
  });
});

import {
  classHint,
  mappingCounts,
  sensitiveAlertHeaders,
  fieldLabel,
  formatFileSize,
  importResultSummary,
  kindLabel,
  statusTone,
  wizardStep,
} from '../lib/imports-ui';

describe('imports-ui: apresentação F3', () => {
  it('tipo em linguagem simples; desconhecido como veio', () => {
    expect(kindLabel('contacts')).toBe('Contatos');
    expect(kindLabel('activities')).toBe('Atividades e histórico');
    expect(kindLabel('outro')).toBe('outro');
  });

  it('tom do estado por status conhecido e desconhecido', () => {
    expect(statusTone('completed')).toBe('sucesso');
    expect(statusTone('failed')).toBe('erro');
    expect(statusTone('canceled')).toBe('aviso');
    for (const s of ['uploading', 'queued', 'processing']) {
      expect(statusTone(s)).toBe('andamento');
    }
    expect(statusTone('desconhecido')).toBe('neutro');
  });

  it('resumo de resultado só afirma o registrado', () => {
    expect(
      importResultSummary({ status: 'completed', rowsImported: 8, rowsTotal: 10, rowCount: 10 }),
    ).toBe('8 de 10 linha(s) consolidadas');
    expect(
      importResultSummary({ status: 'completed', rowsImported: 8, rowsTotal: null, rowCount: 9 }),
    ).toBe('8 de 9 linha(s) consolidadas');
    expect(
      importResultSummary({ status: 'completed', rowsImported: null, rowsTotal: 10, rowCount: 10 }),
    ).toBeNull();
    expect(
      importResultSummary({ status: 'failed', rowsImported: 8, rowsTotal: 10, rowCount: 10 }),
    ).toBe('Falhou — nenhum resultado parcial vale como concluído');
    for (const status of ['uploading', 'queued', 'processing', 'canceled']) {
      expect(
        importResultSummary({ status, rowsImported: null, rowsTotal: null, rowCount: null }),
      ).toBeNull();
    }
  });

  it('campo canônico traduzido com código; desconhecido como veio', () => {
    expect(fieldLabel('full_name')).toBe('Nome completo (full_name)');
    expect(fieldLabel('permission_evidence')).toBe('Permissão: evidência (permission_evidence)');
    expect(fieldLabel('campo_novo')).toBe('campo_novo');
  });

  it('explicação da classificação só onde há consequência', () => {
    expect(classHint('sensitive')).toContain('rejeita');
    expect(classHint('restricted')).toContain('nunca vira canal');
    expect(classHint('ignored')).toContain('não é importada');
    expect(classHint('standard')).toBeNull();
    expect(classHint('outra')).toBeNull();
  });

  it('contador: standard sem campo é pendente, não mapeada; duplicado conta uma vez', () => {
    const headers = ['nome', 'email', 'email', 'obs', 'interno', 'religiao'];
    const counts = mappingCounts(headers, {
      fieldByHeader: { nome: 'full_name' },
      classByHeader: {
        nome: 'standard',
        email: 'standard',
        obs: 'ignored',
        interno: 'restricted',
        religiao: 'sensitive',
      },
    });
    expect(counts).toEqual({
      standard: 1,
      pendingStandard: 1,
      pendingHeaders: ['email'],
      restricted: 1,
      sensitive: 1,
      ignored: 1,
    });
    // Coerente com o mapa enviado: só o standard com campo vira campo.
    const map = buildColumnMap(headers, {
      fieldByHeader: { nome: 'full_name' },
      classByHeader: { nome: 'standard', email: 'standard' },
    });
    expect(Object.keys(map.fields)).toHaveLength(counts.standard);
  });

  it('alerta sensível: detector do servidor e orientação honesta por classificação', () => {
    expect(sensitiveAlertHeaders(['nome', 'religiao', 'religiao', 'cidade'])).toEqual(['religiao']);
    for (const cls of ['ignored', 'restricted', 'standard', 'sensitive']) {
      const hint = classHint(cls, { sensitiveAlert: true });
      expect(hint).toContain('justificativa');
      expect(hint).toContain('retire esta coluna do arquivo');
    }
    expect(classHint('ignored', { sensitiveAlert: true })).not.toBe('Esta coluna não é importada.');
  });

  it('passo do wizard por fase', () => {
    expect(wizardStep('arquivo')).toEqual({ current: 1, total: 4, label: 'Arquivo' });
    expect(wizardStep('mapeamento')).toEqual({ current: 2, total: 4, label: 'Colunas' });
    expect(wizardStep('declaracao')).toEqual({ current: 3, total: 4, label: 'Declaração' });
    for (const phase of ['enviando', 'recuperacao', 'acompanhando']) {
      expect(wizardStep(phase)).toEqual({ current: 4, total: 4, label: 'Envio' });
    }
  });

  it('tamanho de arquivo legível', () => {
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(2048)).toBe('2 KB');
    expect(formatFileSize(5 * 1024 * 1024)).toBe('5,0 MB');
    expect(formatFileSize(-1)).toBe('—');
    expect(formatFileSize(Number.NaN)).toBe('—');
  });
});
