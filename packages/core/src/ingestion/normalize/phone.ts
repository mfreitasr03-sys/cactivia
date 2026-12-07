import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

export type PhoneResult =
  { ok: true; value: string; assumedCountry: boolean } | { ok: false; code: 'invalid_phone' };

/** Telefone em E.164. Sem DDI, assume Brasil (D7) e registra a suposição. */
export function normalizePhone(value: string): PhoneResult {
  const v = value.trim();
  const international = /^(\+|00)/.test(v);
  const input = v.startsWith('00') ? `+${v.slice(2)}` : v;
  const parsed = parsePhoneNumberFromString(input, 'BR');
  if (!parsed || !parsed.isValid()) return { ok: false, code: 'invalid_phone' };
  const e164 = parsed.number;
  if (!/^\+[1-9][0-9]{7,14}$/.test(e164)) return { ok: false, code: 'invalid_phone' };
  return { ok: true, value: e164, assumedCountry: !international };
}
