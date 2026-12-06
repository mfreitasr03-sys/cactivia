export type DocumentResult = { ok: true; value: string } | { ok: false; code: 'invalid_cnpj' };

/** CNPJ: só dígitos, 14, dígitos verificadores válidos. CPF não é aceito (minimização). */
export function normalizeCnpj(value: string): DocumentResult {
  const d = value.replace(/\D/g, '');
  if (d.length !== 14 || /^(\d)\1{13}$/.test(d)) return { ok: false, code: 'invalid_cnpj' };
  const digit = (base: string, weights: number[]) => {
    const sum = weights.reduce((s, w, i) => s + w * Number(base[i]), 0);
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  const w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const d1 = digit(d.slice(0, 12), w1);
  const d2 = digit(d.slice(0, 12) + d1, [6, ...w1]);
  if (Number(d[12]) !== d1 || Number(d[13]) !== d2) return { ok: false, code: 'invalid_cnpj' };
  return { ok: true, value: d };
}
