// Verificação de vida do processo web. Não consulta o banco nem expõe configuração.
export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json({ status: 'ok' }, { headers: { 'cache-control': 'no-store' } });
}
