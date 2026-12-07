/**
 * The token gate must follow the route the router picks, not a second parse of
 * req.url. A local process can send any request target over a raw socket;
 * fetch and app.inject() normalize targets, so these go over net.Socket.
 */
import type { FastifyInstance } from 'fastify';
import * as net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTestApp, TEST_TOKEN } from './helpers/gate-nock';

function raw(port: number, method: string, target: string, token?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    let buf = '';
    s.on('data', (d) => (buf += d.toString('latin1')));
    s.on('end', () => resolve({ status: Number(buf.split(' ', 2)[1]), body: buf.split('\r\n\r\n').slice(1).join('') }));
    s.on('error', reject);
    s.write(
      `${method} ${target} HTTP/1.1\r\nHost: localhost:6688\r\nConnection: close\r\nContent-Length: 0\r\n` +
        (token ? `x-arb-token: ${token}\r\n` : '') +
        '\r\n',
    );
  });
}

describe('API token gate vs raw request targets', () => {
  let app: FastifyInstance;
  let port: number;
  beforeAll(async () => {
    app = makeTestApp();
    await app.listen({ host: '127.0.0.1', port: 0 });
    port = (app.server.address() as net.AddressInfo).port;
  });
  afterAll(async () => {
    await app?.close();
  });

  it('control: origin-form without a token is refused, with the token is served', async () => {
    expect((await raw(port, 'GET', '/api/credentials')).status).toBe(401);
    expect((await raw(port, 'GET', '/api/credentials', TEST_TOKEN)).status).toBe(200);
  });

  // Each target routes to an /api handler, so each must meet the gate.
  it.each([
    ['GET', 'http://localhost:6688/api/credentials'],
    ['GET', 'https://x/api/credentials'],
    ['GET', '/%61pi/credentials#%'],
    ['GET', '*api/credentials'],
    ['GET', 'http://x/api/deals/abc'],
    ['GET', '/%61pi/deals/a%23b#%'],
    ['POST', '*api/deals/abc/stop'],
    ['POST', '/%61pi/deals/abc/stop#%'],
    ['PUT', 'http://x/api/credentials'],
  ])('%s %s never reaches the handler without the token', async (method, target) => {
    const { status, body } = await raw(port, method, target);
    expect(status, `${method} ${target} -> ${status} ${body}`).toBe(401);
  });

  it('serves an absolute-form target that carries the token', async () => {
    expect((await raw(port, 'GET', 'http://localhost:6688/api/credentials', TEST_TOKEN)).status).toBe(200);
  });

  it('keeps /api/health open', async () => {
    expect((await raw(port, 'GET', '/api/health')).status).toBe(200);
  });
});
