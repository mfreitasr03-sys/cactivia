import type { MemberRole } from '@retorna/db';
import type { ReactNode } from 'react';
import { formatDateTime } from '../../lib/dates-ui';
import { homeGuidance, homeHeroState } from '../../lib/home-ui';
import { statusCategory, statusLabel } from '../../lib/imports-ui';
import type { Category } from '../../lib/ui/category';
import { ROLE_HINT, ROLE_LABEL } from '../../lib/ui/roles';
import { buttonClasses } from '../ui/button';
import { cardClasses } from '../ui/card';
import { CATEGORY_CLASSES, StatusChip } from '../ui/category-chip';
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

const tileIconProps = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2.1,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
  className: 'h-6 w-6',
} as const;

/** Tile colorido de ação (mistura v2): cor de categoria + ícone + texto. */
function ActionTile({
  category,
  label,
  href,
  icon,
}: {
  category: Category;
  label: string;
  href: string;
  icon: ReactNode;
}) {
  return (
    <PendingLink
      href={href}
      className={`flex min-h-28 flex-col items-center justify-center gap-2.5 rounded-[var(--radius-tile)] px-1 py-4 text-center transition-opacity hover:opacity-90 ${CATEGORY_CLASSES[category]}`}
    >
      <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-superficie">
        {icon}
      </span>
      <span className="text-rotulo leading-tight font-bold tracking-[-0.01em]">{label}</span>
    </PendingLink>
  );
}

/**
 * Início da organização na mistura v2 (frames mistura-1 claro e
 * mistura-4 escuro): eyebrow, headline, número-herói sobre o fundo de
 * marca, tiles coloridos de ação e card da última importação — só com
 * dados reais; sem lista calculada o herói mostra a base, sem prometer
 * abordáveis, e sem base convida a importar. Horários no fuso da
 * organização; toda navegação mostra carregamento (PendingLink).
 */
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
  const hero = homeHeroState({ contactTotal, hasCalculatedList: latestList !== null });
  const progress =
    lastImport && lastImport.rowsImported !== null && lastImport.rowsTotal
      ? Math.min(100, Math.round((lastImport.rowsImported / lastImport.rowsTotal) * 100))
      : null;
  return (
    <div className="grid gap-5">
      <header>
        <p className="text-eyebrow font-extrabold text-petroleo uppercase">
          Revenue Recovery Intelligence
        </p>
        <h1 className="mt-2 max-w-xl text-titulo font-extrabold">
          Sua próxima venda pode estar parada no seu CRM.
        </h1>
      </header>

      <section
        aria-label="Resumo"
        className="fundo-marca rounded-[var(--radius-painel)] bg-petroleo-escuro p-5 text-sobre-marca sm:p-6"
      >
        <p className="text-eyebrow font-extrabold uppercase opacity-80">
          {hero === 'prontos'
            ? 'Prontos para abordar'
            : hero === 'sem-lista'
              ? 'Contatos na base'
              : 'Comece pela base'}
        </p>
        <p className="mt-2 text-heroi font-extrabold tabular-nums dark:text-acao">
          {hero === 'prontos' ? latestList!.eligible : contactTotal}
        </p>
        <p className="mt-2 max-w-md text-base opacity-85">
          {hero === 'prontos'
            ? `de ${latestList!.total} na lista “${latestList!.name}”, calculada em ${formatDateTime(latestList!.lastCalculatedAt, timeZone)}. Quem pode ser abordado aparece primeiro, com o motivo.`
            : hero === 'sem-lista'
              ? listCount > 0
                ? 'Calcule a lista de reativação para ver quem pode ser abordado, em que ordem e por quê.'
                : 'Monte a lista de reativação para ver quem pode ser abordado, em que ordem e por quê.'
              : 'Importe a base de contatos para a CactivIA diagnosticar quem pode voltar a comprar.'}
        </p>
        <PendingLink
          href={
            hero === 'prontos'
              ? `/o/${orgId}/reativacao/${latestList!.id}`
              : hero === 'sem-lista'
                ? `/o/${orgId}/reativacao`
                : `/o/${orgId}/importacoes`
          }
          className={buttonClasses('primario', 'mt-5 w-full sm:w-auto sm:min-w-64')}
        >
          {hero === 'prontos'
            ? 'Ver lista priorizada'
            : hero === 'sem-lista'
              ? 'Montar lista de reativação'
              : 'Importar base'}
        </PendingLink>
      </section>

      <nav aria-label="Ações" className="grid grid-cols-3 gap-3">
        <ActionTile
          category="alta"
          label="Importar"
          href={`/o/${orgId}/importacoes`}
          icon={
            <svg {...tileIconProps}>
              <path d="M12 19V5" />
              <path d="m5 12 7-7 7 7" />
            </svg>
          }
        />
        <ActionTile
          category="pronto"
          label="Diagnóstico"
          href={
            lastImport ? `/o/${orgId}/importacoes/${lastImport.jobId}` : `/o/${orgId}/importacoes`
          }
          icon={
            <svg {...tileIconProps}>
              <circle cx="12" cy="12" r="8.5" />
              <circle cx="12" cy="12" r="4.5" />
              <circle cx="12" cy="12" r="0.5" fill="currentColor" />
            </svg>
          }
        />
        <ActionTile
          category="recente"
          label="Priorizar"
          href={`/o/${orgId}/reativacao`}
          icon={
            <svg {...tileIconProps}>
              <path d="M4 6.5h16M4 12h10M4 17.5h7" />
            </svg>
          }
        />
      </nav>

      <PendingLink
        href={
          lastImport ? `/o/${orgId}/importacoes/${lastImport.jobId}` : `/o/${orgId}/importacoes`
        }
        className={cardClasses('block transition-colors hover:border-petroleo')}
      >
        <span className="flex items-start justify-between gap-3">
          <span className="text-cartao font-bold">Última importação</span>
          {lastImport ? (
            <StatusChip category={statusCategory(lastImport.status)}>
              {statusLabel(lastImport.status)}
            </StatusChip>
          ) : null}
        </span>
        <span className="mt-1.5 block text-base text-tinta-suave">
          {lastImport
            ? `${lastImport.sourceName ?? 'Arquivo CSV'} · ${formatDateTime(lastImport.createdAt, timeZone)}${
                lastImport.rowsImported !== null && lastImport.rowsTotal !== null
                  ? ` · ${lastImport.rowsImported} de ${lastImport.rowsTotal} registro(s) aceito(s)`
                  : ''
              }`
            : 'Nenhuma importação ainda nesta organização. Toque para importar a base.'}
        </span>
        {progress !== null ? (
          <span
            role="progressbar"
            aria-label="Registros aceitos na última importação"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
            className="mt-4 block h-2 overflow-hidden rounded-full bg-linha"
          >
            <span
              className="block h-full rounded-full bg-petroleo"
              style={{ width: `${progress}%` }}
            />
          </span>
        ) : null}
      </PendingLink>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section className={cardClasses()}>
          <h2 className="text-cartao font-bold">Equipe</h2>
          <p className="mt-1.5 text-base text-tinta-suave">
            {memberCount === 1
              ? 'Só você por enquanto.'
              : `${memberCount} pessoas nesta organização.`}{' '}
            {manager ? 'Convide quem vai operar a reativação e receber as oportunidades.' : null}
          </p>
          <PendingLink
            href={`/o/${orgId}/membros`}
            className={buttonClasses(manager ? 'primario' : 'secundario', 'mt-5')}
          >
            {manager ? 'Convidar e gerenciar membros' : 'Ver membros'}
          </PendingLink>
        </section>
        <section className={cardClasses()}>
          <h2 className="text-cartao font-bold">Seu papel: {ROLE_LABEL[role]}</h2>
          <p className="mt-1.5 text-base text-tinta-suave">{ROLE_HINT[role]}</p>
          <p className="mt-4 text-base text-tinta-suave">
            {homeGuidance({
              contactTotal,
              listCount,
              hasCalculatedList: latestList !== null,
            })}
          </p>
          <PendingLink
            href={`/o/${orgId}/contatos`}
            className="mt-4 inline-flex min-h-12 items-center font-bold text-petroleo hover:underline"
          >
            Ver contatos da base ({contactTotal})
          </PendingLink>
        </section>
      </div>
    </div>
  );
}
