/**
 * Hosted Kloakd MCP server: https://mcp.kloakd.dev/mcp (Cloudflare Worker).
 *
 * Streamable HTTP, stateless: each POST gets a fresh server bound to the
 * caller's credential. The credential is a Kloakd API key, or (once the
 * OAuth sign-in ships in kobe-scraper) an OAuth access token, sent as
 * `Authorization: Bearer ...`. The Worker keeps no data: it passes the
 * credential to api.kloakd.dev, which meters the caller's plan.
 */
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Kloakd } from 'kloakd-sdk';

import { createServer, envOn, taggedFetch } from './server.js';

export interface Env {
  /** API origin, default https://api.kloakd.dev */
  KLOAKD_API_URL?: string;
  /** This server's public origin, default https://mcp.kloakd.dev */
  PUBLIC_URL?: string;
  /** "true" once the OAuth authorization server is live on the API. */
  OAUTH_ENABLED?: string;
  /** "true" adds the browser tools (the API's browser sessions must be on too). */
  BROWSER_TOOLS?: string;
}

const MCP_PATH = '/mcp';
const CLIENT_TTL_MS = 5 * 60 * 1000;
const clients = new Map<string, { at: number; client: Promise<Kloakd> }>();

async function cacheKey(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function clientFor(token: string, env: Env): Promise<Kloakd> {
  const key = await cacheKey(token);
  const hit = clients.get(key);
  if (hit && Date.now() - hit.at < CLIENT_TTL_MS) return hit.client;
  const client = Kloakd.fromApiKey({
    apiKey: token,
    baseUrl: env.KLOAKD_API_URL ?? 'https://api.kloakd.dev',
    fetchImpl: taggedFetch('hosted'),
  });
  clients.set(key, { at: Date.now(), client });
  client.catch(() => clients.delete(key));
  if (clients.size > 5000) clients.clear();
  return client;
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
};

function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function unauthorized(env: Env): Response {
  const origin = env.PUBLIC_URL ?? 'https://mcp.kloakd.dev';
  const headers: Record<string, string> = env.OAUTH_ENABLED === 'true'
    ? { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${MCP_PATH}"` }
    : { 'WWW-Authenticate': 'Bearer realm="kloakd"' };
  return jsonResponse(
    {
      error: 'unauthorized',
      message: 'Send your Kloakd API key as "Authorization: Bearer <key>". Keys: https://app.kloakd.dev/settings/api-keys',
    },
    401,
    headers,
  );
}

/** RFC 9728 protected resource metadata, served once OAuth is live. */
function resourceMetadata(env: Env): Response {
  const origin = env.PUBLIC_URL ?? 'https://mcp.kloakd.dev';
  const api = env.KLOAKD_API_URL ?? 'https://api.kloakd.dev';
  return jsonResponse({
    resource: `${origin}${MCP_PATH}`,
    authorization_servers: [api],
    scopes_supported: ['kloakd'],
    bearer_methods_supported: ['header'],
    resource_name: 'Kloakd',
    resource_documentation: 'https://kloakd.dev/docs/mcp',
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      return withCors(env.OAUTH_ENABLED === 'true' ? resourceMetadata(env) : jsonResponse({ error: 'not_found' }, 404));
    }

    if (url.pathname === '/' && request.method === 'GET') {
      return jsonResponse({
        name: 'Kloakd MCP server',
        endpoint: `${env.PUBLIC_URL ?? 'https://mcp.kloakd.dev'}${MCP_PATH}`,
        transport: 'streamable-http',
        auth: 'Authorization: Bearer <Kloakd API key>',
        docs: 'https://kloakd.dev/docs/mcp',
      });
    }

    if (url.pathname !== MCP_PATH) return withCors(jsonResponse({ error: 'not_found' }, 404));

    const auth = request.headers.get('Authorization') ?? '';
    const token = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim();
    if (!token) return withCors(unauthorized(env));

    // Check the credential before the MCP layer runs, so a bad one gets a 401.
    try {
      await clientFor(token, env);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 401 || status === 403) return withCors(unauthorized(env));
      return withCors(jsonResponse({ error: 'upstream_unavailable', message: 'Kloakd API is unavailable, try again shortly.' }, 503));
    }

    if (request.method !== 'POST') {
      return withCors(jsonResponse({ error: 'method_not_allowed', message: 'This server is stateless: POST only.' }, 405, { Allow: 'POST' }));
    }

    const server = createServer(() => clientFor(token, env), { browser: envOn(env.BROWSER_TOOLS) });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    const res = await transport.handleRequest(request);
    return withCors(res);
  },
};
