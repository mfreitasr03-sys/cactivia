-- PR 2.7c-1 (prova final de integridade): o evento contact.erased deixa de
-- ser inserível diretamente pelos papéis da aplicação. Diagnóstico (teste de
-- falsificação): com a política de 0005, um owner/admin via retorna_app
-- inseria um contact.erased forjado e a função de marcação o aceitava.
-- Correção mínima: (1) as branches de retorna_app/retorna_worker da política
-- de INSERT passam a excluir action='contact.erased'; (2) o evento passa a
-- ser gravado exclusivamente pela função restrita
-- record_contact_erasure_audit (SECURITY DEFINER), que valida membership
-- owner/admin e a organização do contato antes de gravar; (3) branch
-- estreita para o dono da função (retorna_migrator) restrita a esse evento
-- e ao ator do contexto — é o canal da função, não um caminho de aplicação.

DROP POLICY audit_log_insert ON app.audit_log;
--> statement-breakpoint
CREATE POLICY audit_log_insert ON app.audit_log FOR INSERT
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND (
      (actor_type = 'user' AND actor_id = app.current_user_id()
        AND current_user = 'retorna_app' AND action <> 'contact.erased')
      OR (actor_type = 'system' AND current_user = 'retorna_worker'
        AND action <> 'contact.erased')
      OR (action = 'contact.erased' AND actor_type = 'user'
        AND actor_id = app.current_user_id() AND current_user = 'retorna_migrator')
    )
  );
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.record_contact_erasure_audit(
  p_contact_id uuid,
  p_reason_code text,
  p_request_ref text,
  p_counts jsonb,
  p_suppressions_ensured int
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_org uuid;
BEGIN
  SELECT organization_id INTO v_org FROM app.contacts WHERE id = p_contact_id;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'contact_not_found' USING ERRCODE = 'P0002';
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
  INSERT INTO app.audit_log
    (organization_id, actor_type, actor_id, action, entity_type, entity_id, metadata)
  VALUES (
    v_org, 'user', v_user, 'contact.erased', 'contact', p_contact_id::text,
    jsonb_build_object(
      'reasonCode', p_reason_code,
      'counts', p_counts,
      'suppressionsEnsured', p_suppressions_ensured
    ) || CASE WHEN p_request_ref IS NOT NULL
              THEN jsonb_build_object('requestRef', p_request_ref)
              ELSE '{}'::jsonb END
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.record_contact_erasure_audit(uuid, text, text, jsonb, int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.record_contact_erasure_audit(uuid, text, text, jsonb, int) TO retorna_app;
