-- PR 2.7c-2 (anti-ressurreição): novo estado terminal de linha
-- `erasure_suppressed` — a linha foi bloqueada pelo gate de exclusão
-- durante a consolidação e teve `raw`/`normalized` limpos na mesma
-- transação. Nenhuma outra mudança de schema: o CHECK passa a aceitar os
-- 7 estados (os 6 anteriores + o novo).
ALTER TABLE app.import_rows DROP CONSTRAINT import_rows_status;
--> statement-breakpoint
ALTER TABLE app.import_rows ADD CONSTRAINT import_rows_status
  CHECK (status IN ('pending', 'committed', 'skipped', 'invalid', 'conflict', 'duplicate_in_file', 'erasure_suppressed'));
