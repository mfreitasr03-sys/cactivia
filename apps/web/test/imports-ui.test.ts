import { describe, expect, it } from 'vitest';
import {
  buildColumnMap,
  draftMapping,
  isTerminalStatus,
  parseHeaders,
  planParts,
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
