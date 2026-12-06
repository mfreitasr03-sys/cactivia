export type EmailResult = { ok: true; value: string } | { ok: false; code: 'invalid_email' };

/** E-mail: NFC, sem espaços nas pontas, em minúsculas (regra do banco). */
export function normalizeEmail(value: string): EmailResult {
  const v = value.normalize('NFC').trim().toLowerCase();
  if (v.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s.]+$/.test(v))
    return { ok: false, code: 'invalid_email' };
  return { ok: true, value: v };
}
