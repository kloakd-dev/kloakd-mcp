#!/usr/bin/env node
/**
 * Local Kloakd MCP server over stdio.
 *
 *   KLOAKD_API_KEY=sk_live_... npx -y kloakd-mcp
 *
 * KLOAKD_BASE_URL overrides the API (default https://api.kloakd.dev).
 * KLOAKD_BROWSER_TOOLS=1 adds the browser tools (kloakd_browser_*), for
 * accounts with browser sessions on.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Kloakd } from 'kloakd-sdk';

import { createServer, envOn, taggedFetch } from './server.js';

const apiKey = process.env['KLOAKD_API_KEY']?.trim();
const baseUrl = process.env['KLOAKD_BASE_URL']?.trim();

let client: Promise<Kloakd> | null = null;

function getClient(): Promise<Kloakd> {
  if (!apiKey) {
    return Promise.reject(
      new Error('KLOAKD_API_KEY is not set. Create a key at https://app.kloakd.dev/settings/api-keys and add it to your MCP client config.'),
    );
  }
  if (!client) {
    client = Kloakd.fromApiKey({ apiKey, fetchImpl: taggedFetch('stdio'), ...(baseUrl && { baseUrl }) });
    client.catch(() => {
      client = null;
    });
  }
  return client;
}

async function main(): Promise<void> {
  const server = createServer(getClient, { browser: envOn(process.env['KLOAKD_BROWSER_TOOLS']) });
  await server.connect(new StdioServerTransport());
  if (!apiKey) console.error('kloakd-mcp: KLOAKD_API_KEY is not set; tools will report it until it is.');
}

main().catch((err) => {
  console.error('kloakd-mcp failed to start:', err);
  process.exit(1);
});
