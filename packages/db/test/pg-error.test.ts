import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { pgErrorCode } from '../src/pg-error';

describe('pgErrorCode (SLOP-01)', () => {
  it('lê o código direto do objeto de erro', () => {
    expect(pgErrorCode(Object.assign(new Error('deadlock'), { code: '40P01' }))).toBe('40P01');
    expect(pgErrorCode({ code: '23505' })).toBe('23505');
  });

  it('lê o código da cause (invólucro do Drizzle sem code próprio)', () => {
    const err = new Error('query failed', { cause: { code: '42501' } });
    expect(pgErrorCode(err)).toBe('42501');
  });

  it('recupera o SQLSTATE da cause de um DrizzleQueryError real', () => {
    // Instância real do drizzle-orm instalado: o invólucro não tem `code`
    // próprio; o SQLSTATE vive no erro do driver `pg` passado como cause.
    const pgError = Object.assign(new Error('deadlock detected'), {
      code: '40P01',
      severity: 'ERROR',
      detail: 'Process 123 waits for ShareLock on transaction 456; blocked by process 789.',
      hint: 'See server log for query details.',
    });
    const err = new DrizzleQueryError('update "app"."contacts" set "name" = $1', ['x'], pgError);
    expect(err).toBeInstanceOf(DrizzleQueryError);
    expect('code' in err).toBe(false);
    expect(pgErrorCode(err)).toBe('40P01');
  });

  it('percorre cadeia de cause com múltiplos níveis', () => {
    const err = { cause: { cause: { cause: { code: '40P01' } } } };
    expect(pgErrorCode(err)).toBe('40P01');
  });

  it('precedência: o código do erro externo vence o da cause', () => {
    // Regra canônica declarada: vale o primeiro code da cadeia, de fora
    // para dentro (comportamento das seis cópias recursivas removidas).
    expect(pgErrorCode({ code: '55P03', cause: { code: '40P01' } })).toBe('55P03');
  });

  it('deadlock aninhado em dois níveis é identificado (falha das cópias rasas)', () => {
    const err = new Error('wrap', { cause: new Error('wrap2', { cause: { code: '40P01' } }) });
    expect(pgErrorCode(err)).toBe('40P01');
  });

  it('sem código na cadeia devolve undefined', () => {
    expect(pgErrorCode(new Error('boom'))).toBeUndefined();
    expect(pgErrorCode({ cause: new Error('boom') })).toBeUndefined();
    expect(pgErrorCode({ code: '', cause: {} })).toBeUndefined();
  });

  it('nulos, primitivos e estruturas inesperadas não lançam', () => {
    expect(pgErrorCode(null)).toBeUndefined();
    expect(pgErrorCode(undefined)).toBeUndefined();
    expect(pgErrorCode('40P01')).toBeUndefined();
    expect(pgErrorCode(42)).toBeUndefined();
    expect(pgErrorCode({ code: 40_501 })).toBeUndefined();
    expect(pgErrorCode({ code: null, cause: 'texto' })).toBeUndefined();
  });

  it('code não textual é ignorado e a busca segue para a cause', () => {
    expect(pgErrorCode({ code: 123, cause: { code: '57014' } })).toBe('57014');
  });

  it('ciclo de cause termina sem código', () => {
    const a: { cause?: unknown } = {};
    const b: { cause?: unknown } = { cause: a };
    a.cause = b;
    expect(pgErrorCode(a)).toBeUndefined();
  });
});
