-- Contexto de organização por transação, privilégios dos papéis de execução e
-- defaults do schema `app`. Executado pelo papel retorna_migrator.
-- Pré-requisito: papéis criados por `pnpm db:bootstrap`.

-- Sem organização padrão: ausência de contexto é erro, nunca "nenhum filtro".
CREATE FUNCTION app.current_organization_id() RETURNS uuid
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog
AS $$
DECLARE
  v text := current_setting('app.organization_id', true);
BEGIN
  IF v IS NULL OR v = '' THEN
    RAISE EXCEPTION 'RETORNA_TENANT_CONTEXT_MISSING'
      USING HINT = 'Use withTenant() para definir a organização da transação.';
  END IF;
  RETURN v::uuid;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.current_organization_id() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.current_organization_id() TO retorna_app, retorna_worker;
--> statement-breakpoint
REVOKE ALL ON SCHEMA app FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON SCHEMA ops FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA app TO retorna_app, retorna_worker;
--> statement-breakpoint
GRANT USAGE ON SCHEMA ops TO retorna_worker;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON ops.idempotency_keys TO retorna_worker;
--> statement-breakpoint
GRANT SELECT, INSERT ON ops.example_effects TO retorna_worker;
--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE ops.example_effects_id_seq TO retorna_worker;
--> statement-breakpoint
-- Tabelas futuras de `app`: DML para os papéis de execução; o isolamento vem do RLS
-- (obrigatório, verificado pelo teste-guarda).
ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO retorna_app, retorna_worker;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT USAGE, SELECT ON SEQUENCES TO retorna_app, retorna_worker;
