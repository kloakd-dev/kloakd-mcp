import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Kloakd } from 'kloakd-sdk';
import { describe, expect, it } from 'vitest';

import { createServer, taggedFetch } from '../src/server.js';
import { ORG, fakeApi, type Route } from './helpers.js';

const EXPECTED_TOOLS = [
  'kloakd_fetch',
  'kloakd_read',
  'kloakd_extract',
  'kloakd_map_site',
  'kloakd_estimate_crawl',
  'kloakd_start_crawl',
  'kloakd_crawl_status',
  'kloakd_crawl_pages',
  'kloakd_cancel_crawl',
  'kloakd_usage',
  'kloakd_start_crawl_extract',
  'kloakd_crawl_extract_status',
  'kloakd_crawl_extract_results',
  'kloakd_batch_extract',
  'kloakd_batch_status',
  'kloakd_cancel_job',
  'kloakd_extract_html',
  'kloakd_site_apis',
  'kloakd_site_profile',
];

async function connect(routes: Route[], usage?: Record<string, unknown>) {
  const api = fakeApi(routes, usage);
  const kloakd = new Kloakd({ apiKey: 'sk_test_x', organizationId: ORG, fetchImpl: taggedFetch('stdio', api.fetch), maxRetries: 0 });
  const server = createServer(async () => kloakd);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  return { client, api };
}

const textOf = (r: { content: unknown }): string =>
  (r.content as { type: string; text: string }[]).map((c) => c.text).join('\n');

describe('tool list', () => {
  it('has every tool, each with a title and the annotations the directories require', async () => {
    const { client } = await connect([]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED_TOOLS].sort());
    for (const t of tools) {
      expect(t.title ?? t.annotations?.title, t.name).toBeTruthy();
      expect(typeof t.annotations?.readOnlyHint, t.name).toBe('boolean');
      expect(typeof t.annotations?.destructiveHint, t.name).toBe('boolean');
      expect(typeof t.annotations?.openWorldHint, t.name).toBe('boolean');
      expect(t.description?.length ?? 0, t.name).toBeGreaterThan(20);
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName['kloakd_start_crawl']?.annotations?.readOnlyHint).toBe(false);
    expect(byName['kloakd_cancel_crawl']?.annotations?.destructiveHint).toBe(true);
    expect(byName['kloakd_cancel_job']?.annotations?.destructiveHint).toBe(true);
    expect(byName['kloakd_start_crawl_extract']?.annotations?.readOnlyHint).toBe(false);
    expect(byName['kloakd_batch_extract']?.annotations?.readOnlyHint).toBe(false);
  });
});

describe('kloakd_fetch', () => {
  it('returns page text marked as web content, with the plan usage line', async () => {
    const { client, api } = await connect([
      {
        method: 'POST',
        path: '/evadr/fetch',
        body: { success: true, url: 'https://example.com/', status_code: 200, html: '<html><script>x()</script><h1>Hi</h1><p>Body &amp; text</p></html>', anti_bot_bypassed: true, vendor_detected: 'cloudflare' },
      },
    ]);
    const r = await client.callTool({ name: 'kloakd_fetch', arguments: { url: 'https://example.com/' } });
    const t = textOf(r);
    expect(r.isError).toBeFalsy();
    expect(t).toContain('<web_content source="https://example.com/">');
    expect(t).toContain('Hi\nBody & text');
    expect(t).not.toContain('x()');
    expect(t).toContain('bot check passed: cloudflare');
    expect(t).toContain('Kloakd plan: starter, 0.40 of 2.00 GB used, 1.60 GB left.');
    const post = api.calls.find((c) => c.url.includes('/evadr/fetch'));
    expect(post?.url).toContain(`/api/v1/organizations/${ORG}/evadr/fetch`);
    expect(post?.headers.get('X-Kloakd-Client')).toMatch(/^kloakd-mcp\/\S+ \(stdio\)$/);
    expect(post?.headers.get('Authorization')).toBe('Bearer sk_test_x');
  });

  it('sends a robots acknowledgement only when given', async () => {
    const { client, api } = await connect([
      { method: 'POST', path: '/evadr/fetch', body: { success: true, url: 'https://a.test/', status_code: 200, html: '<p>ok</p>' } },
    ]);
    await client.callTool({ name: 'kloakd_fetch', arguments: { url: 'https://a.test/' } });
    await client.callTool({ name: 'kloakd_fetch', arguments: { url: 'https://a.test/', robots_acknowledged_hosts: ['a.test'] } });
    const bodies = api.calls.filter((c) => c.url.includes('/evadr/fetch')).map((c) => c.body as Record<string, unknown>);
    expect(bodies[0]?.['robots_acknowledged_hosts']).toBeUndefined();
    expect(bodies[1]?.['robots_acknowledged_hosts']).toEqual(['a.test']);
  });

  it('turns a robots.txt stop into a question for the user', async () => {
    const { client } = await connect([
      {
        method: 'POST',
        path: '/evadr/fetch',
        status: 409,
        body: { detail: { error: 'ROBOTS_DISALLOWED', message: 'Stopped', reason: 'disallowed', host: 'blocked.test', url: 'https://blocked.test/x', rule: 'Disallow: /' } },
      },
    ]);
    const r = await client.callTool({ name: 'kloakd_fetch', arguments: { url: 'https://blocked.test/x' } });
    expect(r.isError).toBe(true);
    const t = textOf(r);
    expect(t).toContain('Stopped by robots.txt: blocked.test');
    expect(t).toContain('Ask the user');
    expect(t).toContain('robots_acknowledged_hosts: ["blocked.test"]');
  });

  it('says the plan is used up and not to retry', async () => {
    const { client } = await connect([
      { method: 'POST', path: '/evadr/fetch', status: 429, body: { detail: { error: 'gb_exhausted', message: 'GB used up', tier: 'free' } } },
    ]);
    const r = await client.callTool({ name: 'kloakd_fetch', arguments: { url: 'https://a.test/' } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('data is used up');
    expect(textOf(r)).toContain('Do not retry');
  });

  it('cuts long pages at max_chars', async () => {
    const { client } = await connect([
      { method: 'POST', path: '/evadr/fetch', body: { success: true, url: 'https://a.test/', status_code: 200, html: `<p>${'a'.repeat(5000)}</p>` } },
    ]);
    const r = await client.callTool({ name: 'kloakd_fetch', arguments: { url: 'https://a.test/', max_chars: 1000 } });
    expect(textOf(r)).toContain('[Cut at 1,000 of 5,000 characters.');
  });
});

describe('kloakd_read', () => {
  it('returns the reader view title and main text', async () => {
    const { client } = await connect([
      {
        method: 'POST',
        path: '/webgrph/reader-view',
        body: { url: 'https://a.test/post', title: { text: 'A Post' }, mainContent: { extractedText: 'The article body.', htmlSnippet: '' } },
      },
    ]);
    const r = await client.callTool({ name: 'kloakd_read', arguments: { url: 'https://a.test/post' } });
    expect(textOf(r)).toContain('# A Post\n\nThe article body.');
  });
});

describe('kloakd_extract', () => {
  it('sends field names and selectors as the schema', async () => {
    const { client, api } = await connect([
      {
        method: 'POST',
        path: '/kolektr/extract',
        body: { success: true, url: 'https://shop.test/p', method: 'level1', records: [{ name: 'Mug', price: '$9' }], total_records: 1, pages_scraped: 1 },
      },
    ]);
    const r = await client.callTool({
      name: 'kloakd_extract',
      arguments: { url: 'https://shop.test/p', fields: ['name'], selectors: { price: '.price' } },
    });
    expect(textOf(r)).toContain('"price": "$9"');
    const body = api.calls.find((c) => c.url.includes('/kolektr/extract'))?.body as Record<string, unknown>;
    expect(JSON.stringify(body)).toContain('"name":"name"');
    expect(JSON.stringify(body)).toContain('.price');
  });
});

describe('crawl tools', () => {
  it('starts a crawl with a data cap and reports its id', async () => {
    const { client, api } = await connect([{ method: 'POST', path: '/webgrph/crawl', body: { crawl_id: 'c-123', status: 'queued' } }]);
    const r = await client.callTool({ name: 'kloakd_start_crawl', arguments: { url: 'https://a.test/', max_data_mb: 200 } });
    expect(textOf(r)).toContain('Crawl started: c-123');
    const body = api.calls.find((c) => c.method === 'POST' && c.url.endsWith('/webgrph/crawl'))?.body as Record<string, unknown>;
    expect(body['max_data_mb']).toBe(200);
    expect(body['max_pages']).toBeUndefined();
  });

  it('lists crawl pages without a usage call', async () => {
    const { client, api } = await connect([
      {
        method: 'GET',
        path: '/webgrph/crawl/c-123/pages',
        body: { crawl_id: 'c-123', nodes: [{ url: 'https://a.test/', depth: 0, title: 'Home', children: [], metadata: { fetch_status: 'fetched' } }], next_cursor: null, total: 1 },
      },
    ]);
    const r = await client.callTool({ name: 'kloakd_crawl_pages', arguments: { crawl_id: 'c-123' } });
    expect(textOf(r)).toContain('"title": "Home"');
    expect(api.calls.some((c) => c.url.includes('/activity/usage'))).toBe(false);
  });
});

describe('kloakd_usage', () => {
  it('shows the plan and nudges past 75%', async () => {
    const { client } = await connect([], { gb_used: 1.8, gb_remaining: 0.2, gb_pct: 90 });
    const r = await client.callTool({ name: 'kloakd_usage', arguments: {} });
    const t = textOf(r);
    expect(t).toContain('Organisation: Test Org');
    expect(t).toContain('1.80 of 2.00 GB used, 0.20 GB left.');
    expect(t).toContain('90% used');
  });
});

describe('crawl-and-extract tools', () => {
  it('estimates a crawl-and-extract job when fields are given', async () => {
    const { client, api } = await connect([
      { method: 'POST', path: '/webgrph/crawl-extract/estimate', body: { estimated_pages: 40, estimated_gb: 0.02 } },
    ]);
    await client.callTool({ name: 'kloakd_estimate_crawl', arguments: { url: 'https://a.test/', fields: ['name', 'price'] } });
    const call = api.calls.find((c) => c.url.includes('/webgrph/crawl-extract/estimate'));
    expect((call?.body as Record<string, unknown>)['extract']).toBeTruthy();
    expect(api.calls.some((c) => c.method === 'POST' && c.url.endsWith('/webgrph/crawl/estimate'))).toBe(false);
  });

  it('starts a job with fields, selectors and a data cap', async () => {
    const { client, api } = await connect([
      { method: 'POST', path: '/webgrph/crawl-extract', body: { job_id: 'j-1', crawl_id: 'c-1', status: 'queued', limits: {} } },
    ]);
    const r = await client.callTool({
      name: 'kloakd_start_crawl_extract',
      arguments: { url: 'https://a.test/', fields: ['name'], selectors: { price: '.p' }, item_selector: '.card', max_data_mb: 50 },
    });
    expect(textOf(r)).toContain('job started: j-1');
    const body = api.calls.find((c) => c.method === 'POST' && c.url.endsWith('/webgrph/crawl-extract'))?.body as Record<string, unknown>;
    expect(body['max_data_mb']).toBe(50);
    expect(JSON.stringify(body['extract'])).toContain('.card');
    expect(JSON.stringify(body['extract'])).toContain('.p');
  });

  it('returns records marked as web content, without a usage call', async () => {
    const { client, api } = await connect([
      {
        method: 'GET',
        path: '/webgrph/crawl-extract/j-1/results',
        body: { job_id: 'j-1', status: 'completed', total: 1, count: 1, rows: [{ page_url: 'https://a.test/p', row_kind: 'item', item_index: 0, data: { name: 'Lamp' } }], next_cursor: null },
      },
    ]);
    const r = await client.callTool({ name: 'kloakd_crawl_extract_results', arguments: { job_id: 'j-1' } });
    const t = textOf(r);
    expect(t).toContain('<web_content');
    expect(t).toContain('"name": "Lamp"');
    expect(api.calls.some((c) => c.url.includes('/activity/usage'))).toBe(false);
  });
});

describe('batch tools', () => {
  it('starts a batch with fields and selectors', async () => {
    const { client, api } = await connect([
      { method: 'POST', path: '/batch-jobs', body: { id: 'b-1', name: 'batch', status: 'pending', total_items: 2, completed_items: 0, created_at: '' } },
    ]);
    const r = await client.callTool({
      name: 'kloakd_batch_extract',
      arguments: { urls: ['https://a.test/1', 'https://a.test/2'], fields: ['title'], selectors: { title: 'h1' } },
    });
    expect(textOf(r)).toContain('Batch started: b-1 (2 URLs');
    const body = api.calls.find((c) => c.method === 'POST' && c.url.endsWith('/batch-jobs'))?.body as Record<string, unknown>;
    expect(body['fields']).toEqual(['title']);
    expect(body['extraction_config']).toEqual({ selectors: { title: 'h1' } });
  });

  it('cancels a batch through kloakd_cancel_job', async () => {
    const { client, api } = await connect([
      { method: 'POST', path: '/batch-jobs/b-1/cancel', body: { id: 'b-1', status: 'cancelled', total_items: 2, completed_items: 1 } },
    ]);
    const r = await client.callTool({ name: 'kloakd_cancel_job', arguments: { kind: 'batch', id: 'b-1' } });
    expect(textOf(r)).toContain('cancelled');
    expect(api.calls.some((c) => c.url.endsWith('/batch-jobs/b-1/cancel'))).toBe(true);
  });
});

describe('kloakd_extract_html', () => {
  it('sends the HTML, not a URL to fetch', async () => {
    const { client, api } = await connect([
      { method: 'POST', path: '/kolektr/extract/html', body: { success: true, url: 'https://a.test/', method: 'schema', records: [{ title: 'Hi' }], total_records: 1 } },
    ]);
    const r = await client.callTool({
      name: 'kloakd_extract_html',
      arguments: { html: '<h1>Hi</h1>', url: 'https://a.test/', selectors: { title: 'h1' } },
    });
    expect(textOf(r)).toContain('"title": "Hi"');
    const body = api.calls.find((c) => c.url.includes('/kolektr/extract/html'))?.body as Record<string, unknown>;
    expect(body['html']).toBe('<h1>Hi</h1>');
    expect(api.calls.some((c) => c.url.includes('/evadr/fetch'))).toBe(false);
  });
});

describe('site tools', () => {
  it('kloakd_site_profile calls the Evadr profile', async () => {
    const { client, api } = await connect([
      { method: 'POST', path: '/evadr/profile', body: { protection: { vendors: ['cloudflare'] } } },
    ]);
    const r = await client.callTool({ name: 'kloakd_site_profile', arguments: { url: 'https://a.test/' } });
    expect(textOf(r)).toContain('cloudflare');
    expect(api.calls.some((c) => c.url.includes('/evadr/profile'))).toBe(true);
  });

  it('kloakd_site_apis lists detected APIs, or reads one endpoint', async () => {
    const { client, api } = await connect([
      { method: 'GET', path: '/webgrph/detected-apis', body: { apis: [{ endpoint: 'https://a.test/api/items' }] } },
      { method: 'GET', path: '/kolektr/api-data/', body: { records: [{ id: 1 }] } },
    ]);
    const list = await client.callTool({ name: 'kloakd_site_apis', arguments: { page_url: 'https://a.test/' } });
    expect(textOf(list)).toContain('/api/items');
    const one = await client.callTool({ name: 'kloakd_site_apis', arguments: { page_url: 'https://a.test/', endpoint: 'https://a.test/api/items' } });
    expect(textOf(one)).toContain('"id": 1');
    expect(api.calls.some((c) => c.url.includes('/kolektr/api-data/'))).toBe(true);
  });
});
