import { afterEach, describe, expect, it } from 'vitest';
import { startHealthServer, type HealthServer } from '../src/health';

describe('health HTTP do worker', () => {
  let health: HealthServer | undefined;

  afterEach(async () => {
    await health?.stop();
    health = undefined;
  });

  it('responde 200 {"status":"ok"} em GET /health (porta efêmera)', async () => {
    health = await startHealthServer(0);
    expect(health.port).toBeGreaterThan(0);

    const res = await fetch(`http://127.0.0.1:${health.port}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    await expect(res.json()).resolves.toEqual({ status: 'ok' });
  });

  it('query string não muda a resposta de /health', async () => {
    health = await startHealthServer(0);
    const res = await fetch(`http://127.0.0.1:${health.port}/health?probe=1`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: 'ok' });
  });

  it('/ready reflete a dependência: 200 pronta, 503 não pronta ou com erro', async () => {
    health = await startHealthServer(0, async () => true);
    let res = await fetch(`http://127.0.0.1:${health.port}/ready`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: 'ready' });
    await health.stop();

    health = await startHealthServer(0, async () => {
      throw new Error('db fora');
    });
    res = await fetch(`http://127.0.0.1:${health.port}/ready`);
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ status: 'not_ready' });
    // Liveness segue viva mesmo sem readiness.
    res = await fetch(`http://127.0.0.1:${health.port}/health`);
    expect(res.status).toBe(200);
  });

  it('404 em qualquer outro caminho e método', async () => {
    health = await startHealthServer(0);

    const outro = await fetch(`http://127.0.0.1:${health.port}/`);
    expect(outro.status).toBe(404);
    await expect(outro.json()).resolves.toEqual({ status: 'not_found' });

    const post = await fetch(`http://127.0.0.1:${health.port}/health`, { method: 'POST' });
    expect(post.status).toBe(404);
  });

  it('stop fecha o servidor (conexão recusada depois)', async () => {
    health = await startHealthServer(0);
    const { port } = health;
    await health.stop();
    health = undefined;

    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
  });
});
