import { createServer, type Server } from 'node:http';

/**
 * Health HTTP mínimo do worker (staging de demo em hospedagem free).
 *
 * Algumas hospedagens (ex.: Render web service free) só consideram o
 * serviço vivo se ele escutar uma porta HTTP. Este servidor existe só para
 * isso: responde 200 em `/health` e 404 no resto, sem dado nenhum além de
 * `{"status":"ok"}` — sem auth, sem estado, sem tocar filas/jobs.
 *
 * Só sobe quando `PORT` está definida no ambiente (ver main.ts): sem PORT,
 * o comportamento do worker é exatamente o anterior — dev local, CI e
 * background worker dedicado não ganham porta nenhuma.
 */
export interface HealthServer {
  server: Server;
  /** Porta efetivamente escutada (útil com porta efêmera 0 em teste). */
  port: number;
  stop: () => Promise<void>;
}

export function startHealthServer(port: number): Promise<HealthServer> {
  const server = createServer((req, res) => {
    // Só o caminho importa; query string não muda a resposta.
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'not_found' }));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      server.removeListener('error', reject);
      const address = server.address();
      const effectivePort = typeof address === 'object' && address !== null ? address.port : port;
      resolve({
        server,
        port: effectivePort,
        stop: () =>
          new Promise<void>((resolveStop, rejectStop) => {
            server.close((err) => (err ? rejectStop(err) : resolveStop()));
            // Não espera conexões keep-alive ociosas segurarem o shutdown.
            server.closeIdleConnections();
          }),
      });
    });
  });
}
