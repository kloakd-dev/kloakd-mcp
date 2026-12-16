import { afterEach, describe, expect, it, vi } from 'vitest';

import worker from '../src/worker.js';
import { fakeApi } from './helpers.js';

const env = { KLOAKD_API_URL: 'https://api.test', PUBLIC_URL: 'https://mcp.test', OAUTH_ENABLED: 'false' };

const rpc = (method: string, params: unknown = {}, id = 1) =>
  new Request('https://mcp.test/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer sk_test_worker',
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Protocol-Version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });

afterEach(() => vi.unstubAllGlobals());

describe('hosted worker', () => {
  it('answers 401 without a token, with a WWW-Authenticate header', async () => {
    const res = await worker.fetch(new Request('https://mcp.test/mcp', { method: 'POST', body: '{}' }), env);
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('Bearer');
  });

  it('points to protected resource metadata once OAuth is enabled', async () => {
    const on = { ...env, OAUTH_ENABLED: 'true' };
    const res = await worker.fetch(new Request('https://mcp.test/mcp', { method: 'POST', body: '{}' }), on);
    expect(res.headers.get('WWW-Authenticate')).toBe(
      'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp"',
    );
    const meta = await worker.fetch(new Request('https://mcp.test/.well-known/oauth-protected-resource/mcp'), on);
    const body = (await meta.json()) as Record<string, unknown>;
    expect(body['resource']).toBe('https://mcp.test/mcp');
    expect(body['authorization_servers']).toEqual(['https://api.test']);
  });

  it('serves no resource metadata while OAuth is off', async () => {
    const res = await worker.fetch(new Request('https://mcp.test/.well-known/oauth-protected-resource'), env);
    expect(res.status).toBe(404);
  });

  it('answers 401 when the API refuses the key', async () => {
    const api = fakeApi([{ method: 'GET', path: '/auth/whoami', status: 401, body: { detail: 'bad key' } }]);
    vi.stubGlobal('fetch', api.fetch);
    const req = rpc('tools/list');
    req.headers.set('Authorization', 'Bearer sk_bad_key');
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(401);
  });

  it('initialises and lists tools over Streamable HTTP with an API key', async () => {
    const api = fakeApi([]);
    vi.stubGlobal('fetch', api.fetch);
    const init = await worker.fetch(
      rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }),
      env,
    );
    expect(init.status).toBe(200);
    const initBody = (await init.json()) as { result: { serverInfo: { name: string } } };
    expect(initBody.result.serverInfo.name).toBe('kloakd');

    const list = await worker.fetch(rpc('tools/list', {}, 2), env);
    const listBody = (await list.json()) as { result: { tools: { name: string }[] } };
    expect(listBody.result.tools).toHaveLength(19);
    expect(api.calls[0]?.url).toBe('https://api.test/api/v1/auth/whoami');
    expect(api.calls[0]?.headers.get('X-Kloakd-Client')).toContain('(hosted)');
  });

  it('refuses GET on the MCP path (stateless server)', async () => {
    vi.stubGlobal('fetch', fakeApi([]).fetch);
    const req = new Request('https://mcp.test/mcp', { headers: { Authorization: 'Bearer sk_test_worker' } });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(405);
  });
});
