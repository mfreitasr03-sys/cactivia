import type { MemberRole } from '@retorna/db';
import { formatDateTime } from '../../lib/dates-ui';
import { statusLabel } from '../../lib/imports-ui';
import { ROLE_HINT, ROLE_LABEL } from '../../lib/ui/roles';
import { buttonClasses } from '../ui/button';
import { PendingLink } from './pending-link';

export interface OrgHomeSummary {
  contactTotal: number;
  lastImport: {
    jobId: string;
    sourceName: string | null;
    status: string;
    createdAt: string;
    rowsImported: number | null;
    rowsTotal: number | null;
  } | null;
  listCount: number;
  latestList: {
    id: string;
    name: string;
    eligible: number;
    total: number;
    lastCalculatedAt: string | null;
  } | null;
}

function SummaryCard({
  label,
  value,
  detail,
  href,
}: {
  label: string;
  value: string;
  detail: string;
  href: string;
}) {
  return (
    <PendingLink
      href={href}
      className="grid gap-1 rounded-[var(--radius-painel)] border border-linha bg-superficie p-4 hover:border-petroleo"
    >
      <span className="text-xs font-semibold tracking-wide text-tinta-suave uppercase">
        {label}
      </span>
      <span className="text-2xl font-bold">{value}</span>
      <span className="text-sm text-tinta-suave">{detail}</span>
    </PendingLink>
  );
}

export function OrgHomeView({
  orgId,
  role,
  memberCount,
  timeZone,
  contactTotal,
  lastImport,
  listCount,
  latestList,
}: {
  orgId: string;
  role: MemberRole;
  memberCount: number;
  timeZone: string;
} & OrgHomeSummary) {
  const manager = role === 'owner' || role === 'admin';
  return (
    <div className="grid gap-8">
      <section aria-label="Resumo" className="grid gap-3 sm:grid-cols-3">
        <SummaryCard
          label="Contatos na base"
          value={String(contactTotal)}
          detail={
            contactTotal === 0 ? 'Importe a base para começar.' : 'Incorporados pelas importações.'
          }
          href={`/o/${orgId}/contatos`}
        />
        <SummaryCard
          label="Pode ser abordado"
          value={latestList ? String(latestList.eligible) : '—'}
          detail={
            latestList
              ? `de ${latestList.total} na lista “${latestList.name}”, calculada em ${formatDateTime(latestList.lastCalculatedAt, timeZone)}.`
              : listCount > 0
                ? 'Calcule uma lista de reativação para ver quem pode ser abordado.'
                : 'Crie uma lista de reativação para ver quem pode ser abordado, em que ordem e por quê.'
          }
          href={latestList ? `/o/${orgId}/reativacao/${latestList.id}` : `/o/${orgId}/reativacao`}
        />
        <SummaryCard
          label="Última importação"
          value={lastImport ? statusLabel(lastImport.status) : 'Nenhuma'}
          detail={
            lastImport
              ? `${lastImport.sourceName ?? 'Arquivo CSV'} · ${formatDateTime(lastImport.createdAt, timeZone)}${
                  lastImport.rowsImported !== null && lastImport.rowsTotal !== null
                    ? ` · ${lastImport.rowsImported} de ${lastImport.rowsTotal} registro(s) aceito(s)`
                    : ''
                }`
              : 'Nenhuma importação ainda nesta organização.'
          }
          href={
            lastImport ? `/o/${orgId}/importacoes/${lastImport.jobId}` : `/o/${orgId}/importacoes`
          }
        />
      </section>
      <div className="grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-6">
          <h2 className="text-lg font-bold">Equipe</h2>
          <p className="mt-1 text-tinta-suave">
            {memberCount === 1
              ? 'Só você por enquanto.'
              : `${memberCount} pessoas nesta organização.`}{' '}
            {manager ? 'Convide quem vai operar a reativação e receber as oportunidades.' : null}
          </p>
          <a
            href={`/o/${orgId}/membros`}
            className={buttonClasses(manager ? 'primario' : 'secundario', 'mt-5')}
          >
            {manager ? 'Convidar e gerenciar membros' : 'Ver membros'}
          </a>
        </section>
        <section className="border-l-2 border-ambar pl-5">
          <h2 className="text-lg font-bold">Seu papel: {ROLE_LABEL[role]}</h2>
          <p className="mt-1 text-tinta-suave">{ROLE_HINT[role]}</p>
          <p className="mt-6 text-tinta-suave">
            Importe a base, confira o diagnóstico e monte a lista de reativação: quem pode ser
            abordado aparece primeiro, com o motivo — e quem não pode, também com o motivo. Nada é
            enviado a partir das listas.
          </p>
        </section>
      </div>
    </div>
  );
}
