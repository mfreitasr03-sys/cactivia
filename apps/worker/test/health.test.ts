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
