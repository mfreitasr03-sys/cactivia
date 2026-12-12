import { resolveDeclarationTextVersions } from '@retorna/config';
import { listImports } from '@retorna/core/imports';
import { schema } from '@retorna/db';
import { AppShell, PageTitle } from '../../../../components/app/app-shell';
import { ImportsView } from '../../../../components/app/imports-view';
import { requireMemberPage } from '../../../../lib/auth/page';
import { getDb } from '../../../../lib/db';
import { getEnv } from '../../../../lib/env';

export const dynamic = 'force-dynamic';

/**
 * Tela de importações (PR 2.6a): lista, criação, upload em partes, declaração
 * e acompanhamento — tudo sobre as rotas e serviços da Etapa 2.5.
 */
export default async function ImportacoesPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const { user, role, organization } = await requireMemberPage(orgId, `/o/${orgId}/importacoes`);
  const jobs = await listImports(getDb(), { organizationId: orgId, userId: user.id });
  const declarationVersions = resolveDeclarationTextVersions(getEnv().APP_ENV).map(
    (v) => v.version,
  );
  const canImport = (schema.IMPORT_ROLES as readonly string[]).includes(role);
  return (
    <AppShell email={user.email} org={organization} active="importacoes">
      <PageTitle
        title="Importações"
        intro="Importe a base comercial (CSV) para a CactivIA consolidar. Permissão de contato só nasce de evidência ou atestado — nunca da simples presença de telefone ou e-mail."
      />
      <ImportsView
        orgId={orgId}
        initialJobs={jobs}
        declarationVersions={declarationVersions}
        canImport={canImport}
        timeZone={organization.timezone}
      />
    </AppShell>
  );
}
