import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { allowedAddress, serveHttp } from './http';
import { createContext } from './server';

describe('http transport', () => {
  it('lets in only loopback and Tailscale addresses', () => {
    for (const ok of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '100.64.0.1', '100.127.255.1', 'fd7a:115c:a1e0::5'])
      expect(allowedAddress(ok)).toBe(true);
    for (const no of ['192.168.1.5', '10.0.0.2', '100.63.0.1', '100.128.0.1', '8.8.8.8', 'fe80::1', ''])
      expect(allowedAddress(no)).toBe(false);
  });

  const token = 'x'.repeat(43);
  let url = '';
  let server: ReturnType<typeof serveHttp>;
  beforeAll(async () => {
    server = serveHttp({ port: 0, ctx: createContext(), token });
    await new Promise((resolve) => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  it('answers JSON-RPC with the token in a header or the path, and nothing without it', async () => {
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } };
    expect((await post('/mcp', init)).status).toBe(401);
    expect((await post('/mcp', init, { Authorization: 'Bearer wrong' })).status).toBe(401);
    const viaHeader = await post('/mcp', init, { Authorization: `Bearer ${token}` });
    expect(viaHeader.status).toBe(200);
    const body = (await viaHeader.json()) as { result: { serverInfo: { name: string }; capabilities: object } };
    expect(body.result.serverInfo.name).toBe('irgatos');
    // No stream here, so no channel to promise.
    expect(body.result.capabilities).not.toHaveProperty('experimental');
    const viaPath = await post(`/mcp/${token}`, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(((await viaPath.json()) as { result: { tools: unknown[] } }).result.tools.length).toBeGreaterThan(30);
  });

  it('accepts notifications, refuses other methods, paths and bad JSON', async () => {
    const auth = { Authorization: `Bearer ${token}` };
    expect((await post('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, auth)).status).toBe(202);
    expect((await fetch(`${url}/mcp`, { headers: auth })).status).toBe(405);
    expect((await post('/other', {}, auth)).status).toBe(404);
    expect((await post('/mcp', '{nope', auth)).status).toBe(400);
  });
});
