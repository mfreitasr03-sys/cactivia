import type { Database } from '@retorna/db';

/**
 * SLOP-04c — proxy de banco para testes de integração (derivado do
 * dbFailingPurgeIntents do SLOP-02.1): envolve o Database e falha
 * exclusivamente nas consultas que casam com uma regra, pelo ponto de
 * entrada público — sem hook nem export novo em produção.
 *
 * O texto da consulta é a serialização do objeto SQL do drizzle (mesma
 * técnica do precedente): os fragmentos literais do SQL aparecem nele,
 * então `match` discrimina pelo texto (ex.: `insert into
 * app.erasure_requests`, `from app.file_purge_intents i`).
 */
export interface QueryFailureRule {
  /** Casa pelo texto serializado da consulta. */
  match: (queryText: string) => boolean;
  /** Erro lançado no lugar da consulta (sem código, salvo decisão do teste). */
  error: () => Error;
  /** Quantas consultas casadas falham antes de voltar ao normal (padrão: todas). */
  times?: number;
  /**
   * Executado (e aguardado) imediatamente antes de lançar — permite ao
   * teste observar o banco por outra conexão no instante da falha
   * (ex.: comprovar que uma transação anterior já commitou).
   */
  beforeFail?: () => Promise<void>;
  /**
   * SLOP-04d-4: em vez de falhar, aguarda esta promise e depois deixa a
   * consulta original prosseguir (barreira determinística, sem sleep).
   * Não conta como falha. Erros da consulta original propagam normalmente.
   */
  wait?: () => Promise<void>;
}

export interface FailingDb {
  db: Database;
  /** Quantas consultas foram interceptadas e falharam até aqui. */
  failures: () => number;
}

export function dbFailingQueries(db: Database, rules: QueryFailureRule[]): FailingDb {
  const remaining = rules.map((r) => r.times ?? Number.POSITIVE_INFINITY);
  let failures = 0;
  const maybeFail = async (query: unknown): Promise<void> => {
    const text = JSON.stringify(query);
    for (let i = 0; i < rules.length; i++) {
      if (remaining[i]! > 0 && rules[i]!.match(text)) {
        remaining[i]!--;
        if (rules[i]!.wait) {
          await rules[i]!.wait!();
          return;
        }
        failures++;
        await rules[i]!.beforeFail?.();
        throw rules[i]!.error();
      }
    }
  };
  const wrapTx = (tx: object): object =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop === 'execute') {
          return async (query: unknown) => {
            await maybeFail(query);
            return (target as { execute: (q: unknown) => Promise<unknown> }).execute(query);
          };
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'transaction') {
        return (fn: (tx: object) => Promise<unknown>, ...rest: unknown[]) =>
          (
            target as {
              transaction: (
                f: (tx: object) => Promise<unknown>,
                ...r: unknown[]
              ) => Promise<unknown>;
            }
          ).transaction((tx) => fn(wrapTx(tx)), ...rest);
      }
      if (prop === 'execute') {
        return async (query: unknown) => {
          await maybeFail(query);
          return (target as { execute: (q: unknown) => Promise<unknown> }).execute(query);
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as Database;
  return { db: wrapped, failures: () => failures };
}

/**
 * Regra usada para a falha do S1 no fluxo eraseContact (SLOP-04c):
 * intercepta a primeira leitura correspondente a
 * `from app.file_purge_intents i` nesse contexto — ali, é a primeira
 * leitura de candidatos do S1. O filtro, isoladamente, não garante
 * exclusividade do S1 em todo o repositório: ele casa pelo texto da
 * consulta, e a correspondência com o S1 vem do fluxo exercitado pelo
 * teste. O INSERT de intenções dentro do D12 (`insert into
 * app.file_purge_intents`) e o agregado (`from app.file_purge_intents`
 * sem alias/join) não casam com esse texto. Erro sem código: o catch
 * de eraseContact mapeia 55P03/57014/42501 e um código aqui mudaria o
 * desfecho; sem código, a falha propaga como a queda entre D12 e S1.
 */
export function failFirstS1CandidateRead(
  message: string,
  beforeFail?: () => Promise<void>,
): QueryFailureRule {
  return {
    match: (text) => text.includes('from app.file_purge_intents i'),
    error: () => new Error(message),
    times: 1,
    beforeFail,
  };
}

/**
 * Regra da falha pós-locks da consolidação de importação (SLOP-04d-3,
 * cenários 10/11 da Etapa 2.7c-2; substitui o hook test-only
 * `failAfterLocks` do core): arma ao detectar a aquisição de advisory
 * locks (`pg_advisory_xact_lock`), ignora aquisições posteriores —
 * inclusive lotes adicionais da mesma aquisição — e intercepta a
 * primeira consulta subsequente que não seja aquisição de advisory
 * lock, uma única vez. Erro sem SQLSTATE: o catch de processImport
 * mapeia 23505/40P01/40001 e um código aqui mudaria o desfecho; sem
 * código, a falha propaga e a transação inteira aborta (rollback
 * real), como fazia o hook removido. `beforeFail` permite comprovar,
 * por conexão independente, que o backend detém os locks
 * (granted=true) no instante da falha.
 */
export function failFirstQueryAfterAdvisoryLocks(
  message: string,
  beforeFail?: () => Promise<void>,
): QueryFailureRule {
  let armed = false;
  let fired = false;
  return {
    match: (text) => {
      if (text.includes('pg_advisory_xact_lock')) {
        armed = true;
        return false;
      }
      if (armed && !fired) {
        fired = true;
        return true;
      }
      return false;
    },
    error: () => new Error(message),
    times: 1,
    beforeFail,
  };
}

/**
 * Barreira pós-locks da consolidação de importação (SLOP-04d-4,
 * cenário A da Etapa 2.7c-2; substitui o hook test-only
 * `holdTransactionMs` do core): arma ao detectar a aquisição de
 * advisory locks (`pg_advisory_xact_lock`), deixa passar todos os
 * lotes consecutivos de aquisição e, na primeira consulta
 * subsequente que não seja aquisição de lock, sinaliza `reached` e
 * aguarda `release()` antes de deixar a consulta original
 * prosseguir — a transação fica aberta, detendo os locks, sem sleep
 * nem tempo fixo. Dispara uma única vez; `release()` é idempotente
 * (cleanup em `finally` pode chamá-lo em qualquer caminho) e erros
 * da consulta original propagam normalmente após a liberação.
 */
export interface AdvisoryLockBarrier {
  /** Regra para `dbFailingQueries`. */
  rule: QueryFailureRule;
  /** Resolve quando a barreira é alcançada (primeira consulta não-lock). */
  reached: Promise<void>;
  /** Evidência síncrona de que a barreira já foi alcançada. */
  isReached: () => boolean;
  /** Libera a consulta pausada; chamável mais de uma vez. */
  release: () => void;
}

export function pauseFirstQueryAfterAdvisoryLocks(): AdvisoryLockBarrier {
  let armed = false;
  let fired = false;
  let reachedFlag = false;
  let released = false;
  let signalReached!: () => void;
  let signalRelease!: () => void;
  const reached = new Promise<void>((resolve) => {
    signalReached = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    signalRelease = resolve;
  });
  return {
    rule: {
      match: (text) => {
        if (text.includes('pg_advisory_xact_lock')) {
          armed = true;
          return false;
        }
        if (armed && !fired) {
          fired = true;
          return true;
        }
        return false;
      },
      // Nunca lançado: a regra espera (`wait`) em vez de falhar.
      error: () => new Error('pauseFirstQueryAfterAdvisoryLocks: regra de espera, sem falha'),
      times: 1,
      wait: async () => {
        reachedFlag = true;
        signalReached();
        await gate;
      },
    },
    reached,
    isReached: () => reachedFlag,
    release: () => {
      if (!released) {
        released = true;
        signalRelease();
      }
    },
  };
}
