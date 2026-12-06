import { describe, expect, it } from 'vitest';
import { errorMessage } from '../lib/ui/messages';
import {
  buildInviteLink,
  clearPendingInvite,
  FINAL_INVITE_ERRORS,
  INVITE_KEY,
  INVITE_TTL_MS,
  parseInviteFragment,
  readPendingInvite,
  savePendingInvite,
} from '../lib/ui/pending-invite';
import { resolveRootDestination } from '../lib/ui/root-destination';

const ORG = '6f1c2a10-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
const TOKEN = 'A'.repeat(43);

function memoryStore() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

describe('link e convite pendente na aba', () => {
  it('link leva organização e token no fragmento, nunca na query', () => {
    const link = buildInviteLink('https://app.exemplo', ORG, TOKEN);
    const url = new URL(link);
    expect(url.pathname).toBe('/convite');
    expect(url.search).toBe('');
    expect(parseInviteFragment(url.hash)).toEqual({ o: ORG, t: TOKEN });
  });

  it.each([
    ['#o=nao-uuid&t=' + TOKEN],
    ['#o=' + ORG + '&t=curto'],
    ['#o=' + ORG + '&t=<script>' + TOKEN],
    [''],
  ])('fragmento inválido é ignorado: %s', (hash) => expect(parseInviteFragment(hash)).toBeNull());

  it('guarda por 30 minutos e remove ao expirar', () => {
    const s = memoryStore();
    savePendingInvite(s, { o: ORG, t: TOKEN }, 1_000);
    expect(readPendingInvite(s, 1_000 + INVITE_TTL_MS - 1)).toMatchObject({ o: ORG, t: TOKEN });
    expect(readPendingInvite(s, 1_000 + INVITE_TTL_MS)).toBeNull();
    expect(s.m.has(INVITE_KEY)).toBe(false);
  });

  it('conteúdo adulterado é descartado', () => {
    const s = memoryStore();
    s.setItem(INVITE_KEY, '{"o":"x","t":"y","expira":9999999999999}');
    expect(readPendingInvite(s)).toBeNull();
    s.setItem(INVITE_KEY, 'não é json');
    expect(readPendingInvite(s)).toBeNull();
    expect(s.m.size).toBe(0);
  });

  it('limpeza explícita (aceite, cancelamento, logout)', () => {
    const s = memoryStore();
    savePendingInvite(s, { o: ORG, t: TOKEN });
    clearPendingInvite(s);
    expect(readPendingInvite(s)).toBeNull();
  });

  it('só erros definitivos encerram o convite; e-mail diferente e não confirmado mantêm', () => {
    for (const c of [
      'invitation_invalid',
      'invitation_expired',
      'invitation_used',
      'invitation_revoked',
    ]) {
      expect(FINAL_INVITE_ERRORS.has(c)).toBe(true);
    }
    for (const c of [
      'invitation_email_mismatch',
      'email_not_confirmed',
      'concurrent_modification',
    ]) {
      expect(FINAL_INVITE_ERRORS.has(c)).toBe(false);
    }
  });
});

describe('resolução da raiz', () => {
  const org = (id: string, status = 'active', membership_status = 'active') => ({
    id,
    status,
    membership_status,
  });
  const me = (orgs: ReturnType<typeof org>[]) => ({ status: 200, body: { organizations: orgs } });

  it('convite pendente tem prioridade (inclusive após /auth/confirm na mesma aba)', () => {
    expect(resolveRootDestination(true, null)).toEqual({ kind: 'navigate', to: '/convite' });
  });
  it('sem sessão → /entrar', () => {
    expect(resolveRootDestination(false, { status: 401 })).toEqual({
      kind: 'navigate',
      to: '/entrar',
    });
  });
  it('uma organização ativa → /o/<id>', () => {
    expect(resolveRootDestination(false, me([org('a')]))).toEqual({ kind: 'navigate', to: '/o/a' });
  });
  it('nenhuma, várias ou só suspensas → /organizacoes', () => {
    for (const m of [
      me([]),
      me([org('a'), org('b')]),
      me([org('a', 'suspended')]),
      me([org('a', 'active', 'suspended')]),
    ]) {
      expect(resolveRootDestination(false, m)).toEqual({ kind: 'navigate', to: '/organizacoes' });
    }
    expect(resolveRootDestination(false, me([org('a'), org('b', 'suspended')]))).toEqual({
      kind: 'navigate',
      to: '/o/a',
    });
  });
  it('erro de rede ou do servidor → erro com nova tentativa', () => {
    for (const m of [null, { status: 0 }, { status: 500 }, { status: 403 }]) {
      expect(resolveRootDestination(false, m)).toEqual({ kind: 'error' });
    }
  });
});

describe('tradução de erros', () => {
  it.each([
    ['invitation_email_mismatch', 'outro e-mail'],
    ['last_owner', 'outro proprietário'],
    ['concurrent_modification', 'Tente novamente'],
    ['forbidden', 'não permite'],
    ['email_not_confirmed', 'Confirme seu e-mail'],
    ['network_error', 'Sem conexão'],
  ])('%s', (code, text) => expect(errorMessage(code)).toContain(text));

  it('código desconhecido ou ausente usa mensagem genérica, sem detalhes', () => {
    expect(errorMessage('stack trace secreto')).toBe(errorMessage('internal_error'));
    expect(errorMessage(undefined)).toBe(errorMessage('internal_error'));
  });
});
