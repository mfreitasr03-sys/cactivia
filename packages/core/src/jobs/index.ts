// Módulo `jobs`. A definição das filas está em @retorna/config, pois também é
// usada pelas migrações (@retorna/db); reexportada aqui para o domínio e o worker.
export { PGBOSS_SCHEMA, QUEUES, type QueueDefinition } from '@retorna/config';
