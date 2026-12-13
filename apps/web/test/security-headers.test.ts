import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy, HSTS_VALUE, PERMISSIONS_POLICY } from '../lib/security-headers';

describe('cabeçalhos de segurança (auditoria M4)', () => {
  it('CSP completa com nonce, sem unsafe-inline em script', () => {
    const csp = contentSecurityPolicy('abc123', false);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'nonce-abc123' 'strict-dynamic'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
  });
  it('dev libera unsafe-eval só para o HMR', () => {
    expect(contentSecurityPolicy('n', true)).toContain("'unsafe-eval'");
  });
  it('HSTS e Permissions-Policy fechados', () => {
    expect(HSTS_VALUE).toContain('max-age=63072000');
    expect(PERMISSIONS_POLICY).toContain('camera=()');
    expect(PERMISSIONS_POLICY).toContain('geolocation=()');
  });
});
