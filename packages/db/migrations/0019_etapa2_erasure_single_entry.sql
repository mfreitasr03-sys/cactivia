-- Correção F1 (PR #23, auditoria 2.7c-2, M1): o journal tinha `when`
-- não-monotônico (0017–0020 sintéticos, menores que o `when` real de
-- 0016) e o migrador do drizzle-orm 0.45.4 só aplica entradas com `when`
-- maior que o `max(created_at)` registrado — em banco existente,
-- 0017–0020 eram ignoradas silenciosamente por `db:migrate`. Os `when`
-- de 0017–0020 foram corrigidos no journal e as instruções abaixo foram
-- tornadas re-executáveis (IF NOT EXISTS / IF EXISTS) para que a
-- re-execução pós-correção não falhe em bancos já resetados.
-- PR 2.7c-1 (fronteira única D12, arquitetura A2 aprovada): a exclusão de
-- contato passa a ter UM único ponto de entrada executável pela aplicação —
-- app.erase_contact(...) — com prova de autorização por assinatura Ed25519
-- (chave privada só no servidor; chaves públicas em ops.erasure_signing_keys;
-- verificação por pgsodium). As funções auxiliares deixam de ser executáveis
-- por retorna_app e os DMLs diretos exclusivos da exclusão são revogados:
-- nenhum efeito parcial (auditoria, marca, deleção) é alcançável isolado.

-- A extensão pgsodium é criada pelo bootstrap (canal administrativo, dono
-- do banco): o migrador NÃO é superusuário neste projeto e extensões não
-- confiáveis exigem superusuário. Aqui apenas se EXIGE a presença dela.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgsodium') THEN
    RAISE EXCEPTION 'pgsodium ausente: execute o bootstrap (canal administrativo) antes das migrations';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS ops.erasure_signing_keys (
  key_id text PRIMARY KEY,
  public_key bytea NOT NULL,
  status text NOT NULL DEFAULT 'current',
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  CONSTRAINT erasure_signing_keys_len CHECK (octet_length(public_key) = 32),
  CONSTRAINT erasure_signing_keys_status CHECK (status IN ('current', 'previous', 'retired'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS erasure_signing_keys_one_current
  ON ops.erasure_signing_keys (status) WHERE status = 'current';
--> statement-breakpoint
REVOKE ALL ON ops.erasure_signing_keys FROM PUBLIC;
--> statement-breakpoint
DROP POLICY IF EXISTS suppression_entries_insert_migrator ON app.suppression_entries;
--> statement-breakpoint
CREATE POLICY suppression_entries_insert_migrator ON app.suppression_entries FOR INSERT
  TO retorna_migrator
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.erase_contact(
  p_contact_id uuid,
  p_reason_code text,
  p_request_ref text,
  p_signing_key_id text,
  p_suppression_version text,
  p_identities jsonb,
  p_signature bytea,
  p_max_affected_rows int DEFAULT 20000
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_org uuid;
  v_emails1 text[]; v_phones1 text[]; v_ref_ds1 text[]; v_ref_id1 text[];
  v_emails2 text[]; v_phones2 text[]; v_ref_ds2 text[]; v_ref_id2 text[];
  v_key text; v_keys text[];
  v_snap_set jsonb; v_caller_set jsonb;
  v_canon text; v_tuples_canon text; v_tuple_count int;
  v_pubkey bytea;
  v_permissions int; v_timeline int; v_observations int;
  v_deals_detached int; v_deals_anonymized int; v_staging int;
  v_counts jsonb; v_total int; v_ensured int := 0; v_channels int;
  v_files int := 0;
  v_t record;
BEGIN
  SELECT organization_id INTO v_org FROM app.contacts WHERE id = p_contact_id;
  IF v_org IS NULL THEN
    RETURN jsonb_build_object('outcome', 'contact_not_found');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM app.memberships m
     WHERE m.organization_id = v_org AND m.user_id = v_user
       AND m.status = 'active' AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'erasure_forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_reason_code NOT IN ('titular_request', 'legal_order', 'internal_review') THEN
    RAISE EXCEPTION 'invalid_reason_code' USING ERRCODE = 'P0001';
  END IF;

  -- Snapshot 1 (identidades do contato).
  SELECT coalesce(array_agg(value_normalized ORDER BY value_normalized), '{}')
    INTO v_emails1 FROM app.contact_channels
   WHERE contact_id = p_contact_id AND channel = 'email';
  SELECT coalesce(array_agg(DISTINCT value_normalized), '{}')
    INTO v_phones1 FROM app.contact_channels
   WHERE contact_id = p_contact_id AND channel <> 'email';
  SELECT coalesce(array_agg(data_source_id::text ORDER BY data_source_id, external_id), '{}'),
         coalesce(array_agg(external_id ORDER BY data_source_id, external_id), '{}')
    INTO v_ref_ds1, v_ref_id1 FROM app.external_refs
   WHERE contact_id = p_contact_id AND entity_type = 'contact';

  -- Locks B2: chaves no formato exato da consolidação, ordem lexicográfica.
  SELECT array_agg(k ORDER BY k) INTO v_keys FROM (
    SELECT 'email:' || e AS k FROM unnest(v_emails1) AS e
    UNION ALL SELECT 'phone:' || p FROM unnest(v_phones1) AS p
    UNION ALL SELECT 'ext:' || ds || ':' || eid FROM unnest(v_ref_ds1, v_ref_id1) AS x(ds, eid)
  ) s;
  IF v_keys IS NOT NULL THEN
    FOREACH v_key IN ARRAY v_keys LOOP
      PERFORM pg_advisory_xact_lock(hashtext('import:' || v_key));
    END LOOP;
  END IF;

  -- Snapshot 2: divergência contra o snapshot 1 = instável, zero efeitos.
  SELECT coalesce(array_agg(value_normalized ORDER BY value_normalized), '{}')
    INTO v_emails2 FROM app.contact_channels
   WHERE contact_id = p_contact_id AND channel = 'email';
  SELECT coalesce(array_agg(DISTINCT value_normalized), '{}')
    INTO v_phones2 FROM app.contact_channels
   WHERE contact_id = p_contact_id AND channel <> 'email';
  SELECT coalesce(array_agg(data_source_id::text ORDER BY data_source_id, external_id), '{}'),
         coalesce(array_agg(external_id ORDER BY data_source_id, external_id), '{}')
    INTO v_ref_ds2, v_ref_id2 FROM app.external_refs
   WHERE contact_id = p_contact_id AND entity_type = 'contact';
  IF v_emails1 IS DISTINCT FROM v_emails2 OR v_phones1 IS DISTINCT FROM v_phones2
     OR v_ref_ds1 IS DISTINCT FROM v_ref_ds2 OR v_ref_id1 IS DISTINCT FROM v_ref_id2 THEN
    RETURN jsonb_build_object('outcome', 'erasure_unstable');
  END IF;

  -- Conjunto assinado (kind, origin, value) deve ser EXATAMENTE o snapshot.
  SELECT jsonb_agg(x ORDER BY x) INTO v_snap_set FROM (
    SELECT jsonb_build_array('email', '', e) AS x FROM unnest(v_emails2) AS e
    UNION ALL SELECT jsonb_build_array('phone', '', p) FROM unnest(v_phones2) AS p
    UNION ALL SELECT jsonb_build_array('external_ref', ds, eid) FROM unnest(v_ref_ds2, v_ref_id2) AS u(ds, eid)
  ) s;
  SELECT jsonb_agg(x ORDER BY x), count(*) INTO v_caller_set, v_tuple_count FROM (
    SELECT jsonb_build_array(e->>'kind', coalesce(e->>'origin', ''), e->>'value') AS x
      FROM jsonb_array_elements(p_identities) AS e
  ) s;
  IF v_snap_set IS DISTINCT FROM v_caller_set THEN
    RETURN jsonb_build_object('outcome', 'erasure_unstable');
  END IF;

  -- Canônico assinado (segmentos com prefixo de comprimento em octetos).
  WITH t AS (
    SELECT e->>'kind' AS kind, coalesce(e->>'origin', '') AS origin, e->>'value' AS value,
           e->>'hmac' AS hmac,
           (SELECT coalesce(string_agg(h, ',' ORDER BY h), '')
              FROM jsonb_array_elements_text(coalesce(e->'allHmacs', '[]'::jsonb)) AS h) AS alljoined
      FROM jsonb_array_elements(p_identities) AS e
  ), enc AS (
    SELECT (octet_length(convert_to(kind, 'UTF8'))::text || ':' || kind
          || octet_length(convert_to(origin, 'UTF8'))::text || ':' || origin
          || octet_length(convert_to(value, 'UTF8'))::text || ':' || value
          || octet_length(convert_to(hmac, 'UTF8'))::text || ':' || hmac
          || octet_length(convert_to(alljoined, 'UTF8'))::text || ':' || alljoined) AS seg
      FROM t
  )
  SELECT coalesce(string_agg(seg, '' ORDER BY convert_to(seg, 'UTF8')), '')
    INTO v_tuples_canon FROM enc;
  v_canon :=
       octet_length(convert_to('retorna/erasure/v1', 'UTF8'))::text || ':' || 'retorna/erasure/v1'
    || octet_length(convert_to(v_org::text, 'UTF8'))::text || ':' || v_org::text
    || octet_length(convert_to(p_contact_id::text, 'UTF8'))::text || ':' || p_contact_id::text
    || octet_length(convert_to(v_user::text, 'UTF8'))::text || ':' || v_user::text
    || octet_length(convert_to(p_reason_code, 'UTF8'))::text || ':' || p_reason_code
    || octet_length(convert_to(coalesce(p_request_ref, ''), 'UTF8'))::text || ':' || coalesce(p_request_ref, '')
    || octet_length(convert_to(p_signing_key_id, 'UTF8'))::text || ':' || p_signing_key_id
    || octet_length(convert_to(p_suppression_version, 'UTF8'))::text || ':' || p_suppression_version
    || octet_length(convert_to(v_tuple_count::text, 'UTF8'))::text || ':' || v_tuple_count::text
    || v_tuples_canon;

  -- Chave pública confiável e verificação Ed25519 (pgsodium).
  SELECT public_key INTO v_pubkey FROM ops.erasure_signing_keys
   WHERE key_id = p_signing_key_id AND status IN ('current', 'previous');
  IF v_pubkey IS NULL THEN
    RAISE EXCEPTION 'signing_key_unavailable' USING ERRCODE = 'P0001';
  END IF;
  IF NOT pgsodium.crypto_sign_verify_detached(p_signature, convert_to(v_canon, 'UTF8'), v_pubkey) THEN
    RAISE EXCEPTION 'invalid_signature' USING ERRCODE = 'P0001';
  END IF;

  -- Pré-contagem D4 (mesmas definições do serviço).
  SELECT count(*)::int INTO v_permissions FROM app.communication_permissions p
   WHERE p.contact_channel_id IN (SELECT id FROM app.contact_channels WHERE contact_id = p_contact_id);
  SELECT count(*)::int INTO v_timeline FROM app.timeline_events WHERE contact_id = p_contact_id;
  SELECT count(*)::int INTO v_observations FROM app.field_observations WHERE contact_id = p_contact_id;
  SELECT count(*)::int INTO v_deals_detached FROM app.deals
   WHERE contact_id = p_contact_id AND company_id IS NOT NULL;
  SELECT count(*)::int INTO v_deals_anonymized FROM app.deals
   WHERE contact_id = p_contact_id AND company_id IS NULL;
  SELECT count(*)::int INTO v_staging FROM app.import_rows r
   WHERE r.contact_id = p_contact_id OR (r.normalized IS NOT NULL AND (
     EXISTS (SELECT 1 FROM unnest(v_emails2) AS e WHERE
       (r.normalized->'identity'->'emails') @> jsonb_build_array(e)
       OR (r.normalized->'activity'->'contactRef'->'emails') @> jsonb_build_array(e))
     OR EXISTS (SELECT 1 FROM unnest(v_phones2) AS p WHERE
       (r.normalized->'identity'->'phones') @> jsonb_build_array(p)
       OR (r.normalized->'activity'->'contactRef'->'phones') @> jsonb_build_array(p))
     OR EXISTS (SELECT 1 FROM unnest(v_ref_ds2, v_ref_id2) AS x(ds, eid)
                  JOIN app.import_jobs j ON j.id = r.import_job_id AND j.data_source_id = x.ds::uuid
                 WHERE (r.normalized->'identity'->>'externalId') = x.eid
                    OR (r.normalized->'activity'->'contactRef'->>'externalId') = x.eid)
   ));
  -- channels = número de LINHAS de canais do contato (como o serviço conta).
  SELECT count(*)::int INTO v_channels FROM app.contact_channels WHERE contact_id = p_contact_id;
  v_counts := jsonb_build_object(
    'channels', v_channels,
    'permissions', v_permissions,
    'timelineEvents', v_timeline,
    'observations', v_observations,
    'externalRefs', coalesce(array_length(v_ref_id2, 1), 0),
    'dealsDetached', v_deals_detached,
    'dealsAnonymized', v_deals_anonymized,
    'stagingRows', v_staging);
  v_total := (v_counts->>'channels')::int + v_permissions + v_timeline + v_observations
    + (v_counts->>'externalRefs')::int + v_deals_detached + v_deals_anonymized + v_staging;
  IF v_total > p_max_affected_rows THEN
    RETURN jsonb_build_object('outcome', 'erasure_requires_async', 'counts', v_counts);
  END IF;

  -- Supressões: por tupla, block erasure all/all vigente (qualquer versão da
  -- lista assinada) dispensa inserção; senão insere na versão assinada.
  -- Só reason='erasure' satisfaz a garantia: um block de outro motivo
  -- (opt_out, legal etc.) pode ser liberado por outro fluxo e não protege
  -- a exclusão — ele nunca dispensa a criação do block 'erasure'.
  FOR v_t IN
    SELECT e->>'kind' AS kind, e->>'hmac' AS hmac,
           (SELECT array_agg(h ORDER BY h) FROM jsonb_array_elements_text(coalesce(e->'allHmacs', '[]'::jsonb)) AS h) AS allarr
      FROM jsonb_array_elements(p_identities) AS e
  LOOP
    IF EXISTS (
      SELECT 1 FROM app.suppression_entries se
       WHERE se.value_kind = v_t.kind AND se.effect = 'block'
         AND se.channel = 'all' AND se.purpose = 'all'
         AND se.reason = 'erasure'
         AND encode(se.value_hmac, 'hex') = ANY (v_t.allarr)
         AND NOT EXISTS (SELECT 1 FROM app.suppression_entries s2 WHERE s2.supersedes_id = se.id)
    ) THEN
      v_ensured := v_ensured + 1;
    ELSE
      INSERT INTO app.suppression_entries
        (organization_id, channel, purpose, value_kind, value_hmac, key_version,
         effect, reason, scope_justification, pending_review, source, created_by)
      VALUES
        (v_org, 'all', 'all', v_t.kind, decode(v_t.hmac, 'hex'), p_suppression_version,
         'block', 'erasure', 'Exclusão de contato (D12): alcance total do identificador.',
         false, 'contact_erasure', v_user);
      v_ensured := v_ensured + 1;
    END IF;
  END LOOP;

  -- Auditoria (função restrita da 0018, mesmo ponto da transação).
  PERFORM app.record_contact_erasure_audit(p_contact_id, p_reason_code, p_request_ref, v_counts, v_ensured);

  -- Negócios (D-2): com empresa, desvínculo sanitizado; sem empresa, marca
  -- exclusivamente pela função restrita da 0017.
  IF v_deals_detached > 0 THEN
    UPDATE app.deals
       SET contact_id = NULL, title = NULL, loss_reason_raw = NULL,
           raw = '{}'::jsonb, updated_at = now()
     WHERE contact_id = p_contact_id AND company_id IS NOT NULL;
  END IF;
  FOR v_t IN SELECT id FROM app.deals WHERE contact_id = p_contact_id AND company_id IS NULL LOOP
    PERFORM app.mark_deal_anonymized_by_erasure(v_t.id);
  END LOOP;

  -- Staging da pessoa e marcador de expurgo de arquivos.
  WITH del AS (
    DELETE FROM app.import_rows r
     WHERE r.contact_id = p_contact_id OR (r.normalized IS NOT NULL AND (
       EXISTS (SELECT 1 FROM unnest(v_emails2) AS e WHERE
         (r.normalized->'identity'->'emails') @> jsonb_build_array(e)
         OR (r.normalized->'activity'->'contactRef'->'emails') @> jsonb_build_array(e))
       OR EXISTS (SELECT 1 FROM unnest(v_phones2) AS p WHERE
         (r.normalized->'identity'->'phones') @> jsonb_build_array(p)
         OR (r.normalized->'activity'->'contactRef'->'phones') @> jsonb_build_array(p))
       OR EXISTS (SELECT 1 FROM unnest(v_ref_ds2, v_ref_id2) AS x(ds, eid)
                    JOIN app.import_jobs j ON j.id = r.import_job_id AND j.data_source_id = x.ds::uuid
                   WHERE (r.normalized->'identity'->>'externalId') = x.eid
                      OR (r.normalized->'activity'->'contactRef'->>'externalId') = x.eid)
     ))
     RETURNING r.import_job_id)
  SELECT count(*)::int INTO v_files FROM app.import_files f
   WHERE f.import_job_id IN (SELECT DISTINCT import_job_id FROM del);

  -- Contato: cascatas removem canais, permissões, eventos, observações e refs.
  DELETE FROM app.contacts WHERE id = p_contact_id;

  RETURN jsonb_build_object(
    'outcome', 'erased',
    'counts', v_counts,
    'suppressionsEnsured', v_ensured,
    'filePurge', CASE WHEN v_files > 0 THEN 'pending' ELSE 'not_applicable' END);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.erase_contact(uuid, text, text, text, text, jsonb, bytea, int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.erase_contact(uuid, text, text, text, text, jsonb, bytea, int) TO retorna_app;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION app.record_contact_erasure_audit(uuid, text, text, jsonb, int) FROM retorna_app;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION app.mark_deal_anonymized_by_erasure(uuid) FROM retorna_app;
--> statement-breakpoint
REVOKE DELETE ON app.contacts, app.import_rows, app.deals FROM retorna_app;
--> statement-breakpoint
REVOKE UPDATE (contact_id, title, loss_reason_raw, raw, updated_at) ON app.deals FROM retorna_app;
--> statement-breakpoint
REVOKE UPDATE (name, name_normalized, updated_at) ON app.companies FROM retorna_app;
--> statement-breakpoint
DROP POLICY IF EXISTS contacts_delete_web ON app.contacts;
--> statement-breakpoint
DROP POLICY IF EXISTS import_rows_delete_web ON app.import_rows;
--> statement-breakpoint
DROP POLICY IF EXISTS deals_delete_web ON app.deals;
--> statement-breakpoint
DROP POLICY IF EXISTS deals_update_web ON app.deals;
--> statement-breakpoint
DROP POLICY IF EXISTS companies_update_web ON app.companies;
