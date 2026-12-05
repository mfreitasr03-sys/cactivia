/** Papéis de banco (ADR-004). Nenhum é superusuário; nenhum tem BYPASSRLS. */
export const ROLES = {
  migrator: 'retorna_migrator',
  app: 'retorna_app',
  worker: 'retorna_worker',
} as const;

export const RUNTIME_ROLES = [ROLES.app, ROLES.worker] as const;
