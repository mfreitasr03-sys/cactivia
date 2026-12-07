import { createHash } from 'node:crypto';
import type { CanonicalCandidate, IdentityKeys } from './types';

/** JSON com chaves ordenadas: mesma entrada → mesma saída (determinismo). */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Chaves exatas na ordem do D4 (id externo → e-mail → telefone), prefixadas por tipo. */
export function identityKeyList(k: IdentityKeys): string[] {
  return [
    ...(k.externalId ? [`x:${k.externalId}`] : []),
    ...k.emails.map((e) => `e:${e}`),
    ...k.phones.map((p) => `p:${p}`),
  ];
}

interface Group {
  externalId: string | null;
  firstRow: number;
}

/**
 * D4 dentro do próprio arquivo. Sem correspondência aproximada e sem mescla:
 * - chaves que levam a identidades diferentes → `conflict` (nenhuma é mesclada);
 * - mesma identidade com id externo diferente → `conflict`;
 * - registro idêntico a um anterior → `duplicate_in_file`;
 * - mesma identidade em outra linha (ex.: outro negócio do mesmo contato) é permitido.
 * A comparação com registros já persistidos é do PR 2.5.
 */
export class IdentityTracker {
  private readonly keyToGroup = new Map<string, number>();
  private readonly groups: Group[] = [];
  private readonly fingerprints = new Map<string, number>();

  apply(c: CanonicalCandidate): CanonicalCandidate {
    if (c.status !== 'valid') return c;
    const keys = c.kind === 'contacts' ? c.identity : c.activity!.contactRef;
    const list = identityKeyList(keys);
    const rowNumber = c.origin.ref.type === 'file' ? c.origin.ref.rowNumber : 0;

    const found = new Set<number>();
    for (const k of list) {
      const g = this.keyToGroup.get(k);
      if (g !== undefined) found.add(g);
    }
    const foundGroups = [...found];
    const externalClash =
      foundGroups.length === 1 &&
      keys.externalId !== null &&
      this.groups[foundGroups[0]!]!.externalId !== null &&
      this.groups[foundGroups[0]!]!.externalId !== keys.externalId;
    if (foundGroups.length > 1 || externalClash) {
      c.status = 'conflict';
      c.issues.push({ level: 'row', code: 'identity_conflict_in_file' });
      c.inFile = {
        status: 'conflict',
        identityGroup: null,
        duplicateOfRow: null,
        conflictingRows: foundGroups.map((g) => this.groups[g]!.firstRow).sort((a, b) => a - b),
      };
      return c;
    }

    let group = foundGroups[0];
    if (group === undefined) {
      group = this.groups.push({ externalId: keys.externalId, firstRow: rowNumber }) - 1;
    } else if (keys.externalId && !this.groups[group]!.externalId) {
      this.groups[group]!.externalId = keys.externalId;
    }
    for (const k of list) this.keyToGroup.set(k, group);

    const fp = sha256(
      stableStringify({
        group,
        data: c.kind === 'contacts' ? c.contact : c.activity,
        restricted: c.restricted,
      }),
    );
    const dupOf = this.fingerprints.get(fp);
    if (dupOf !== undefined) {
      c.status = 'duplicate_in_file';
      c.inFile = {
        status: 'duplicate_in_file',
        identityGroup: group,
        duplicateOfRow: dupOf,
        conflictingRows: [],
      };
      return c;
    }
    this.fingerprints.set(fp, rowNumber);
    c.inFile = {
      status: 'unique',
      identityGroup: group,
      duplicateOfRow: null,
      conflictingRows: [],
    };
    return c;
  }
}

/**
 * `timeline_events.dedup_key` (§7): (fonte, referência de origem) quando a origem tem
 * id; senão hash de (contato resolvido, tipo, data, conteúdo normalizado). O contato é
 * o id persistido, resolvido no PR 2.5 — por isso a chave não é pré-calculada aqui.
 */
export function eventDedupKey(input: {
  dataSourceId: string;
  sourceRef: string | null;
  contactId: string;
  type: string;
  occurredAt: string;
  summary: string | null;
  body: string | null;
}): string {
  if (input.sourceRef)
    return `src:${sha256(stableStringify([input.dataSourceId, input.sourceRef]))}`;
  return `h:${sha256(
    stableStringify([
      input.contactId,
      input.type,
      input.occurredAt,
      input.summary ?? '',
      input.body ?? '',
    ]),
  )}`;
}
