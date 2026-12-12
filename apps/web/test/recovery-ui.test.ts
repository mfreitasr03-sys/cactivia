import { describe, expect, it } from 'vitest';
import { factorDetailLabel, mainReasonLabel } from '../lib/recovery-ui';

describe('recovery-ui (2.9)', () => {
  it('traduz detalhe de fator e preserva a moeda declarada', () => {
    expect(factorDetailLabel('recency_31_90d')).toBe('Interagiu há 1–3 meses');
    expect(factorDetailLabel('value_top_10pct:BRL')).toBe(
      'Valor entre os 10% maiores da lista (BRL)',
    );
    expect(factorDetailLabel('codigo_novo')).toBe('codigo_novo');
  });

  it('motivo principal é o fator de maior peso; sem fatores, null', () => {
    expect(
      mainReasonLabel([
        { code: 'recency', points: 6, detail: 'recency_181_365d' },
        { code: 'stage', points: 25, detail: 'stage_proposal' },
      ]),
    ).toBe('Chegou a receber proposta');
    expect(mainReasonLabel(null)).toBeNull();
    expect(mainReasonLabel([])).toBeNull();
    expect(mainReasonLabel([{ code: 'recency', points: 0, detail: 'recency_absent' }])).toBe(
      'Sem sinais registrados para priorizar',
    );
  });
});
