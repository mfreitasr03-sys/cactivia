/**
 * Cabeçalhos de segurança (auditoria M4): CSP completa com nonce por
 * requisição (script anti-flash do tema e scripts do Next), HSTS sob
 * https e Permissions-Policy fechada. Estilo inline continua permitido
 * (atributos style do React); script inline só com nonce.
 */
export function contentSecurityPolicy(nonce: string, isDev: boolean): string {
  const scriptSrc = isDev
    ? `'self' 'nonce-${nonce}' 'strict-dynamic' 'unsafe-eval'`
    : `'self' 'nonce-${nonce}' 'strict-dynamic'`;
  return [
    `default-src 'self'`,
    `script-src ${scriptSrc}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob:`,
    `font-src 'self' data:`,
    `connect-src 'self'`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `frame-ancestors 'none'`,
  ].join('; ');
}

export const PERMISSIONS_POLICY =
  'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()';

export const HSTS_VALUE = 'max-age=63072000; includeSubDomains';
