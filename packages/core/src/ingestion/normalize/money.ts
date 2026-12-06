export type DecimalStyle = 'comma' | 'dot';
export type MoneyResult =
  | { ok: true; value: string; currencyFromSymbol: string | null }
  | { ok: false; code: 'invalid_amount' | 'amount_out_of_range' };

const SYMBOLS: [RegExp, string][] = [
  [/^R\$/i, 'BRL'],
  [/^US\$/i, 'USD'],
  [/^€/, 'EUR'],
];
const MAX = 999_999_999_999.99;

/**
 * Valor monetário não negativo com até 2 casas, no estilo decimal declarado (A5; pt-BR
 * por padrão). Separador de milhar só em grupos de 3. Saída: "1234.56". Ambiguidade
 * vira erro, nunca adivinhação.
 */
export function normalizeAmount(value: string, style: DecimalStyle): MoneyResult {
  let v = value.replace(/[\s\u00a0]/g, '');
  let currencyFromSymbol: string | null = null;
  for (const [re, code] of SYMBOLS) {
    if (re.test(v)) {
      currencyFromSymbol = code;
      v = v.replace(re, '');
      break;
    }
  }
  const [thousands, decimal] = style === 'comma' ? ['.', ','] : [',', '.'];
  const t = thousands === '.' ? '\\.' : ',';
  const dec = decimal === '.' ? '\\.' : ',';
  const re = new RegExp(`^(\\d{1,3}(?:${t}\\d{3})+|\\d+)(?:${dec}(\\d{1,2}))?$`);
  const m = re.exec(v);
  if (!m) return { ok: false, code: 'invalid_amount' };
  const int = m[1]!.split(thousands).join('');
  const frac = (m[2] ?? '').padEnd(2, '0');
  const out = `${BigInt(int).toString()}.${frac}`;
  if (Number(out) > MAX) return { ok: false, code: 'amount_out_of_range' };
  return { ok: true, value: out, currencyFromSymbol };
}

export type CurrencyResult = { ok: true; value: string } | { ok: false; code: 'invalid_currency' };

/** Moeda ISO 4217 (3 letras maiúsculas) ou símbolo conhecido. */
export function normalizeCurrency(value: string): CurrencyResult {
  const v = value.trim().toUpperCase();
  const bySymbol: Record<string, string> = { R$: 'BRL', US$: 'USD', '€': 'EUR' };
  const c = bySymbol[v] ?? v;
  return /^[A-Z]{3}$/.test(c) ? { ok: true, value: c } : { ok: false, code: 'invalid_currency' };
}
