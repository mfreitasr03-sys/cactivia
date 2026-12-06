// Exporta para o GITHUB_ENV só o necessário do `supabase status` (sem chaves secretas).
import { execSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const status = JSON.parse(execSync('pnpm exec supabase status -o json', { encoding: 'utf8' }));
console.info('Campos disponíveis:', Object.keys(status).join(', '));
const pick = (...names) => names.map((n) => status[n]).find(Boolean);
const out = {
  SUPABASE_URL: pick('API_URL'),
  SUPABASE_PUBLISHABLE_KEY: pick('PUBLISHABLE_KEY', 'ANON_KEY'),
  E2E_MAIL_URL: pick('MAILPIT_URL', 'INBUCKET_URL', 'LOCAL_SMTP_URL') ?? 'http://127.0.0.1:54324',
};
for (const [k, v] of Object.entries(out)) {
  if (!v) throw new Error(`supabase status sem ${k}`);
  if (/sb_secret_|service_role/i.test(String(v))) throw new Error(`${k} parece chave secreta`);
  appendFileSync(process.env.GITHUB_ENV, `${k}=${v}\n`);
}
console.info('Exportados:', Object.keys(out).join(', '));
