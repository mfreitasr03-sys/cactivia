-- Etapa 2, PR 2.5b (correção autorizada): a especificação (§12.2/§12.9) manda a
-- web gravar o resultado da finalização no job — SHA-256 calculado no servidor,
-- tamanho e total de linhas —, mas a migration 0007 concedeu à web UPDATE só de
-- (status, updated_at) em app.import_jobs. Esta migration concede exatamente as
-- três colunas da finalização, e nada além: sem UPDATE irrestrito, sem tocar em
-- outros papéis, sem alterar políticas de RLS.
GRANT UPDATE (file_sha256, byte_size, row_count) ON app.import_jobs TO retorna_app;
