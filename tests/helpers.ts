import { vi } from 'vitest';

export const ORG = '11111111-2222-3333-4444-555555555555';

export interface Route {
  method?: string;
  /** Substring of the request path. */
  path: string;
  status?: number;
  body: unknown;
}

/** A fake api.kloakd.dev: routes matched in order by method and path substring. */
export function fakeApi(routes: Route[], usage: Record<string, unknown> = {}) {
  const calls: { method: string; url: string; body: unknown; headers: Headers }[] = [];
  const all: Route[] = [
    ...routes,
    {
      method: 'GET',
      path: '/api/v1/auth/whoami',
      body: { organization_id: ORG, organization_name: 'Test Org', plan_tier: 'starter', entitled_modules: [], credential: 'api_key' },
    },
    {
      method: 'GET',
      path: '/activity/usage',
      body: { tier: 'starter', allowed: true, gb_used: 0.4, gb_limit: 2, gb_remaining: 1.6, gb_pct: 20, topup_gb_remaining: 0, ...usage },
    },
  ];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ method, url, body, headers: new Headers(init?.headers) });
    const route = all.find((r) => (r.method ?? 'GET') === method && url.includes(r.path));
    if (!route) return new Response(JSON.stringify({ detail: `no fake route for ${method} ${url}` }), { status: 404 });
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}
