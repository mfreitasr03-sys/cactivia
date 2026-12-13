import { describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client';

describe('pool do banco (auditoria de altos)', () => {
  it('aplica tetos de pool/conexão/ociosidade quando informados', async () => {
    const db = createDatabase('postgres://u:p@127.0.0.1:1/db', 'test-pool', {
      max: 7,
      connectionTimeoutMs: 1234,
      idleTimeoutMs: 5678,
    });
    const options = (db.$client as unknown as { options: Record<string, unknown> }).options;
    expect(options['max']).toBe(7);
    expect(options['connectionTimeoutMillis']).toBe(1234);
    expect(options['idleTimeoutMillis']).toBe(5678);
    await db.$client.end();
  });
});
