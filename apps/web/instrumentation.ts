// Validação do ambiente ao iniciar o servidor. O Next.js só registra erros deste
// hook e continua no ar; por isso o processo é encerrado explicitamente.
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { appEnvSchema, loadEnv } = await import('@retorna/core/config');
  try {
    loadEnv(appEnvSchema);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
