-- PR 2.7c-1 (validação final D-2): a marca anonymized_by_erasure deixa de
-- ser gravável por UPDATE direto. A transição passa a ser exclusivamente a
-- função restrita abaixo, invocada pelo fluxo D12 (eraseContact) na mesma
-- transação da auditoria contact.erased.

-- 1) Web perde o grant direto da coluna (0016 o havia concedido).
REVOKE UPDATE (anonymized_by_erasure) ON app.deals FROM retorna_app;
--> statement-breakpoint
-- 2) Worker perde o UPDATE amplo e recebe apenas as colunas que usa
-- (consolidação), sem a marca.
REVOKE UPDATE ON app.deals FROM retorna_worker;
--> statement-breakpoint
GRANT UPDATE (
  contact_id, company_id, title, stage, status, amount, currency,
  product_names, loss_reason_raw, loss_reason_code, opened_at, closed_at,
  raw, updated_at
) ON app.deals TO retorna_worker;
--> statement-breakpoint
-- 3) Função restrita de transição D12. SECURITY DEFINER com search_path
-- fixo; valida, a partir do contexto autenticado (app.current_user_id(),
-- a mesma âncora de identidade de todas as políticas RLS):
--   - membership ativa owner/admin na organização do negócio;
--   - negócio sem empresa e ainda vinculado a um contato;
--   - existência, NESTA transação, do evento contact.erased do contato,
--     gravado pelo mesmo ator — sem auditoria, sem marca.
-- A sanitização é inseparável: a própria função a executa ao marcar.
CREATE OR REPLACE FUNCTION app.mark_deal_anonymized_by_erasure(p_deal_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_org uuid;
  v_contact uuid;
  v_company uuid;
BEGIN
  SELECT organization_id, contact_id, company_id
    INTO v_org, v_contact, v_company
    FROM app.deals WHERE id = p_deal_id;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'deal_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM app.memberships m
     WHERE m.organization_id = v_org AND m.user_id = v_user
       AND m.status = 'active' AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'erasure_forbidden' USING ERRCODE = '42501';
  END IF;
  IF v_company IS NOT NULL OR v_contact IS NULL THEN
    RAISE EXCEPTION 'deal_not_eligible_for_erasure_mark' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM app.audit_log a
     WHERE a.organization_id = v_org
       AND a.action = 'contact.erased'
       AND a.entity_type = 'contact'
       AND a.entity_id = v_contact::text
       AND a.actor_type = 'user'
       AND a.actor_id = v_user
  ) THEN
    RAISE EXCEPTION 'erasure_audit_missing' USING ERRCODE = 'P0001';
  END IF;
  UPDATE app.deals
     SET contact_id = NULL, title = NULL, loss_reason_raw = NULL,
         raw = '{}'::jsonb, anonymized_by_erasure = true, updated_at = now()
   WHERE id = p_deal_id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.mark_deal_anonymized_by_erasure(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.mark_deal_anonymized_by_erasure(uuid) TO retorna_app;
