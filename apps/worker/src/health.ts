import { createServer, type Server } from 'node:http';

/**
 * Health HTTP mínimo do worker (staging de demo em hospedagem free).
 *
 * Algumas hospedagens (ex.: Render web service free) só consideram o
 * serviço vivo se ele escutar uma porta HTTP. Este servidor existe só para
 * isso: `/health` é liveness (processo vivo) e `/ready` é readiness
 * (dependências respondendo, via callback); 404 no resto, sem dado nenhum
 * além do status — sem auth e sem expor detalhe de erro.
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

export function startHealthServer(
  port: number,
  readiness?: () => Promise<boolean>,
): Promise<HealthServer> {
  const server = createServer((req, res) => {
    // Só o caminho importa; query string não muda a resposta.
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.method === 'GET' && path === '/ready') {
      // Readiness com teto curto: dependência travada vira 503, nunca espera
      // infinita nem detalhe interno na resposta.
      const check = readiness ? readiness() : Promise.resolve(true);
      const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000));
      void Promise.race([check, timeout])
        .catch(() => false)
        .then((ready) => {
          res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: ready ? 'ready' : 'not_ready' }));
        });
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
