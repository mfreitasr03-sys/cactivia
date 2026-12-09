/** Papéis de banco (ADR-004). Nenhum é superusuário; nenhum tem BYPASSRLS. */
export const ROLES = {
  migrator: 'retorna_migrator',
  app: 'retorna_app',
  worker: 'retorna_worker',
  // Papel de CLI do executor de monitoramento (G-21/G-22, migration 0024):
  // só-leitura em M1–M7 + write estreito em `ops.monitor_check_runs`.
  // NÃO entra em RUNTIME_ROLES: não é um papel de serviço (web/worker).
  monitor: 'retorna_monitor',
} as const;

export const RUNTIME_ROLES = [ROLES.app, ROLES.worker] as const;
