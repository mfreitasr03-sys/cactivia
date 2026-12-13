// Testes de integração usam SOMENTE os papéis de execução e de migração — nunca o admin.
function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Variável ${name} ausente. Veja docs/development/environments.md.`);
  return v;
}
export const urls = {
  migrator: required('DATABASE_URL_MIGRATOR'),
  app: required('DATABASE_URL_APP'),
  // Fase WhatsApp: inbound roda no papel worker (contexto de sistema).
  worker: required('DATABASE_URL_WORKER'),
  monitor: required('DATABASE_URL_MONITOR'),
};
