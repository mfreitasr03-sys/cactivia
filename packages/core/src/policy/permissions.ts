import { sql } from 'drizzle-orm';
import type { Tx } from '@retorna/db';

/**
 * Serviço `policy` de permissões derivadas da importação (§12.8, PR 2.5d).
 *
 * Quem grava `communication_permissions` a partir de uma linha de CSV é o
 * worker, dentro da transação de consolidação. Este serviço concentra as
 * obrigações que o banco NÃO garante (§10.6):
 *
 * - **I8:** permissão com `attestation_id` só usa canal presente em
 *   `permission_attestations.channels` do atestado referenciado — a lista é
 *   conferida aqui, canal a canal, antes de inserir.
 * - **I5:** concessão após revogação exige evidência nova e POSTERIOR à
 *   revogação vigente do mesmo destino/finalidade — a cadeia (§10.3) é
 *   consultada na mesma transação; evidência anterior ou igual é recusada.
 *
 * Sem evidência válida, nenhum registro é criado: o contato é importado e
 * pode ser analisado, mas não contatado (§12.8). A presença de um telefone
 * ou e-mail no arquivo nunca é, por si só, evidência.
 */

export interface RowPermissionEvidence {
  purpose: string;
  legalBasis: string;
  /** ISO 8601 — quando a autorização foi capturada na origem. */
  capturedAt: string;
  /** Descrição textual da evidência, como veio normalizada do arquivo. */
  evidence: string;
}

export interface CoveringAttestation {
  id: string;
  channels: string[];
  purpose: string;
  legalBasis: string;
  /** ISO 8601 — `attested_at` do atestado. */
  attestedAt: string;
  rowScope: unknown;
}

/** O atestado cobre a linha? `row_scope` do §10.2: `all` ou faixa `rows`. */
export function attestationCoversRow(rowScope: unknown, rowNumber: number): boolean {
  if (typeof rowScope !== 'object' || rowScope === null) return false;
  const scope = rowScope as { type?: unknown; from?: unknown; to?: unknown };
  if (scope.type === 'all') return true;
  if (scope.type === 'rows' && typeof scope.from === 'number' && typeof scope.to === 'number') {
    return rowNumber >= scope.from && rowNumber <= scope.to;
  }
  return false;
}

export interface ImportPermissionChannel {
  contactChannelId: string;
  channel: string;
}

export interface ApplyImportPermissionsInput {
  organizationId: string;
  importJobId: string;
  importRowId: string;
  sourceRowNumber: number;
  /** Canais que ESTA linha forneceu para o contato resolvido. */
  channels: ImportPermissionChannel[];
  rowEvidence: RowPermissionEvidence | null;
  /** Atestado que cobre esta linha, quando existe (§12.8). */
  attestation: CoveringAttestation | null;
}

export interface ApplyImportPermissionsResult {
  granted: number;
  /** Evidência já refletida na cadeia (replay/reimportação ou mais antiga). */
  alreadyReflected: number;
  /** I5: revogação vigente sem evidência posterior — concessão recusada. */
  blockedByRevocation: number;
}

interface GrantCandidate {
  purpose: string;
  legalBasis: string;
  capturedAt: Date;
  evidence: Record<string, unknown>;
  attestationId: string | null;
}

function candidateFor(
  channel: string,
  rowEvidence: RowPermissionEvidence | null,
  attestation: CoveringAttestation | null,
): GrantCandidate | null {
  if (rowEvidence) {
    return {
      purpose: rowEvidence.purpose,
      legalBasis: rowEvidence.legalBasis,
      capturedAt: new Date(rowEvidence.capturedAt),
      evidence: { kind: 'csv_row_evidence', description: rowEvidence.evidence },
      // I8: o vínculo com o atestado só existe para canal da lista dele.
      attestationId: attestation && attestation.channels.includes(channel) ? attestation.id : null,
    };
  }
  if (attestation && attestation.channels.includes(channel)) {
    return {
      purpose: attestation.purpose,
      legalBasis: attestation.legalBasis,
      capturedAt: new Date(attestation.attestedAt),
      evidence: { kind: 'attestation', attestation_id: attestation.id },
      attestationId: attestation.id,
    };
  }
  return null;
}

interface ChainTail {
  id: string;
  status: string;
  captured_at: Date | string | null;
}

function rowsOf(result: unknown): Record<string, unknown>[] {
  return (result as { rows?: Record<string, unknown>[] }).rows ?? [];
}

export async function applyImportPermissions(
  tx: Tx,
  input: ApplyImportPermissionsInput,
): Promise<ApplyImportPermissionsResult> {
  const result: ApplyImportPermissionsResult = {
    granted: 0,
    alreadyReflected: 0,
    blockedByRevocation: 0,
  };
  for (const channel of input.channels) {
    const candidate = candidateFor(channel.channel, input.rowEvidence, input.attestation);
    if (!candidate) continue;
    if (candidate.attestationId && input.attestation) {
      // I8 — invariante do candidateFor; se um dia ela falhar, é bug, não dado.
      if (!input.attestation.channels.includes(channel.channel)) {
        throw new Error('I8 violated: attestation channel check bypassed');
      }
    }
    const tailRows = rowsOf(
      await tx.execute(sql`
        select cp.id, cp.status, cp.captured_at
        from app.communication_permissions cp
        where cp.organization_id = ${input.organizationId}
          and cp.contact_channel_id = ${channel.contactChannelId}
          and cp.purpose = ${candidate.purpose}
          and not exists (
            select 1 from app.communication_permissions s
            where s.organization_id = cp.organization_id and s.supersedes_id = cp.id
          )
        order by cp.seq desc
        limit 1`),
    );
    const tail = (tailRows[0] as unknown as ChainTail | undefined) ?? null;
    const tailCapturedAt = tail?.captured_at ? new Date(tail.captured_at).getTime() : null;
    const newCapturedAt = candidate.capturedAt.getTime();

    let supersedesId: string | null = null;
    if (tail) {
      if (tail.status === 'revoked') {
        // I5: sem evidência estritamente posterior à revogação, não concede.
        if (tailCapturedAt === null || newCapturedAt <= tailCapturedAt) {
          result.blockedByRevocation += 1;
          continue;
        }
        supersedesId = tail.id;
      } else {
        // Vigente concedida: mesma evidência ou mais antiga não duplica nem
        // regride a cadeia; evidência mais nova a sucede.
        if (newCapturedAt <= (tailCapturedAt ?? 0)) {
          result.alreadyReflected += 1;
          continue;
        }
        supersedesId = tail.id;
      }
    }

    await tx.execute(sql`
      insert into app.communication_permissions
        (organization_id, contact_channel_id, channel, purpose, legal_basis,
         status, source, evidence, attestation_id, import_job_id,
         source_row_number, import_row_id, captured_at, supersedes_id)
      values (${input.organizationId}, ${channel.contactChannelId}, ${channel.channel},
              ${candidate.purpose}, ${candidate.legalBasis}, 'granted', 'csv_import',
              ${JSON.stringify(candidate.evidence)}::jsonb, ${candidate.attestationId},
              ${input.importJobId}, ${input.sourceRowNumber}, ${input.importRowId},
              ${candidate.capturedAt.toISOString()}, ${supersedesId})`);
    result.granted += 1;
  }
  return result;
}
