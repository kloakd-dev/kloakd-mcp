/**
 * Browser tools: a real browser on a Kloakd crawler that the agent drives
 * one step at a time (GAP-API-23 in kobe-scraper).
 *
 *   kloakd_browser_open     POST   browser/sessions
 *   kloakd_browser_act      POST   browser/sessions/{id}/actions
 *   kloakd_browser_observe  POST   browser/sessions/{id}/actions {action: observe}
 *                           (GET   browser/sessions/{id} while it is still opening)
 *   kloakd_browser_close    DELETE browser/sessions/{id}
 *   kloakd_browser_sign_in  POST   browser/sessions/{id}/actions {action: sign_in}
 *   kloakd_browser_save_login POST browser/sessions/{id}/actions {action: save_login}
 *
 * Private sign-in (GAP-API-30): the agent asks; a person types the password
 * or code in the Kloakd dashboard, the crawler types it into the page, and
 * the agent never sees it. Off on the API unless KLOAKD_BROWSER_SIGN_IN.
 *
 * Off unless the server is created with `browser: true` (KLOAKD_BROWSER_TOOLS
 * for stdio, BROWSER_TOOLS for the Worker): the API's routes are themselves
 * off unless KLOAKD_BROWSER_SESSIONS is set, and per-minute pricing is the
 * owner's open decision.
 *
 * Each look lists the page's visible interactive elements, numbered; the
 * agent acts on an element by its number (`ref`). A number is valid until
 * the next look, and every step returns a new look.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Kloakd } from 'kloakd-sdk';
import { z } from 'zod';

import { DEFAULT_MAX_CHARS, clip, errorText, untrusted, usageLine } from './format.js';

type ClientFactory = () => Promise<Kloakd>;

/** The SDK's transport, which kloakd-sdk 0.8.1 has no browser namespace over. */
interface Transport {
  requestWithStatus<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; body: T }>;
}

function transportOf(c: Kloakd): Transport {
  const t = (c as unknown as { _transport?: Transport })._transport;
  if (!t || typeof t.requestWithStatus !== 'function') {
    throw new Error('this kloakd-sdk version has no transport the browser tools can use');
  }
  return t;
}

/** A look at the page, as the API returns it (application/browser_sessions/observe.py). */
interface Look {
  url?: string;
  title?: string;
  outline?: string;
  truncated?: boolean;
  screenshot?: string;
}

/** A session's state (channel.py), with the id the routes add. */
interface SessionState {
  session_id?: string;
  status?: 'starting' | 'ready' | 'closed' | 'failed' | string;
  page?: Look;
  error?: string;
  ended?: string;
}

/** One step's answer (actions.run_step / worker.run_session). */
interface StepResult {
  ok?: boolean;
  error?: string;
  closed?: boolean;
  page?: Look;
  needs_sign_in?: SignInRequest;
  signed_in?: { sign_in_id: string; kind: string; username?: boolean; password?: boolean; code?: boolean; submitted?: boolean };
  saved_login?: { session_artifact_id: string; domain?: string };
  sign_in_url?: string;
  link_expires_at?: number;
}

/** A sign-in waiting for a person (private_sign_in.py ``public``); it holds no value. */
interface SignInRequest {
  sign_in_id: string;
  status: string;
  kind: 'password' | 'code';
  fields: string[];
  domain: string;
  url: string;
}

const DASHBOARD_SESSIONS_URL = 'https://app.kloakd.dev/browser-sessions';

const BROWSER_INSTRUCTIONS = `
- A browser you drive step by step (log-in-free pages, search boxes, filters, "load more", multi-step forms): kloakd_browser_open, then kloakd_browser_act with the numbers from the last look, then kloakd_browser_close. Prefer kloakd_read or kloakd_fetch when one page's content is enough. Ask the user before a step that buys, sends, posts or deletes something.
- At a sign-in page or a one-time-code prompt, never ask the user for a password or code in the chat: call kloakd_browser_sign_in, tell the user to sign in at ${DASHBOARD_SESSIONS_URL}, and call it again with the sign_in_id until it is done. kloakd_browser_save_login keeps the signed-in session for later.`;

export const browserInstructions = (): string => BROWSER_INSTRUCTIONS;

const sessionField = z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/).describe('The session_id kloakd_browser_open returned');
const screenshotField = z.boolean().default(false).describe('Also return a screenshot of the visible part of the page');

const CLOSE_CHECKS = 6;
const CLOSE_CHECK_MS = 500;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const path = (id: string, rest = ''): string => `browser/sessions/${encodeURIComponent(id)}${rest}`;

/** The look as text the agent reads, plus the screenshot as an image when there is one. */
function lookContent(head: string, look: Look | undefined, maxChars: number): CallToolResult['content'] {
  const parts: string[] = [head];
  if (look) {
    parts.push(`Page: ${look.title || '(no title)'} — ${look.url ?? ''}`);
    const outline = (look.outline ?? '').trim();
    const body = outline
      ? `Interactive elements (act on one by its number, ref):\n${outline}${look.truncated ? '\n[More elements than listed: scroll and look again.]' : ''}`
      : 'No interactive elements are visible. Scroll, wait, or look again.';
    parts.push(untrusted(look.url ?? 'browser', clip(body, maxChars)));
  }
  const content: CallToolResult['content'] = [{ type: 'text', text: parts.join('\n\n') }];
  if (look?.screenshot) content.push({ type: 'image', data: look.screenshot, mimeType: 'image/png' });
  return content;
}

interface ErrorFields {
  name?: string;
  statusCode?: number;
  code?: string;
  message?: string;
}

/** Browser-specific wording for the API's refusals; everything else as the other tools word it. */
function browserError(err: unknown, sessionId?: string): string {
  const e = (err ?? {}) as ErrorFields;
  const msg = e.message ?? '';
  if (e.name === 'TimeoutError' || e.name === 'AbortError') {
    return sessionId
      ? 'The browser did not answer in time. Call kloakd_browser_observe to see where the page is now.'
      : 'Opening the browser took too long to wait for. It may still open; it closes by itself when idle. Try kloakd_browser_open again in a minute.';
  }
  if (e.statusCode === 404 && e.code === 'not_available') {
    return 'Private sign-in is not available on this Kloakd account yet.';
  }
  if (e.statusCode === 404) {
    return /not available/i.test(msg)
      ? 'Browser sessions are not available on this Kloakd account yet.'
      : `No browser session ${sessionId ?? ''} (it has ended or never existed). Open a new one with kloakd_browser_open.`.replace('  ', ' ');
  }
  if (e.statusCode === 409 && e.code === 'concurrent_limit') {
    return 'This account already has as many browser sessions open as it may. Close one with kloakd_browser_close, then try again.';
  }
  if (e.statusCode === 409 && e.code === 'session_not_ready') {
    return 'The browser session is not ready (still opening, or ended). Call kloakd_browser_observe to see its state.';
  }
  if (e.statusCode === 503 && e.code === 'no_browser_free') {
    return 'Every Kloakd browser is in use right now. Try again in a minute.';
  }
  if (e.statusCode === 502 && e.code === 'session_failed') {
    return `The browser did not open: ${msg || 'unknown reason'}.`;
  }
  if (e.statusCode === 504) return 'The browser did not answer in time. Call kloakd_browser_observe to see where the page is now.';
  return errorText(err);
}

async function call(
  getClient: ClientFactory,
  sessionId: string | undefined,
  fn: (t: Transport, c: Kloakd) => Promise<{ content: CallToolResult['content']; isError?: boolean; usage?: boolean }>,
): Promise<CallToolResult> {
  let client: Kloakd;
  try {
    client = await getClient();
  } catch (err) {
    return { content: [{ type: 'text', text: errorText(err) }], isError: true };
  }
  try {
    const r = await fn(transportOf(client), client);
    if (r.usage) {
      try {
        const u = await client.usage();
        const first = r.content[0];
        if (first && first.type === 'text') first.text += `\n\n${usageLine(u)}`;
      } catch {
        // a failure to read usage never fails the tool
      }
    }
    return { content: r.content, ...(r.isError && { isError: true }) };
  } catch (err) {
    return { content: [{ type: 'text', text: browserError(err, sessionId) }], isError: true };
  }
}

/** A failed step's reason, with what to do when the session has ended. */
const stepError = (e: string | undefined): string =>
  `${e ?? 'unknown reason'}${/has ended/.test(e ?? '') ? '. Open a new one with kloakd_browser_open' : ''}`;

/** The state of a session that is not answering steps (opening, ended or failed), in words. */
function stateText(id: string, s: SessionState): string {
  switch (s.status) {
    case 'starting':
      return `Browser session ${id} is still opening. Call kloakd_browser_observe again in a few seconds.`;
    case 'closed':
      return `Browser session ${id} has ended (${s.ended ?? 'closed'}). Open a new one with kloakd_browser_open.`;
    case 'failed':
      return `Browser session ${id} failed: ${s.error ?? 'unknown reason'}. Open a new one with kloakd_browser_open.`;
    default:
      return `Browser session ${id}: ${s.status ?? 'unknown state'}.`;
  }
}

export function registerBrowserTools(server: McpServer, getClient: ClientFactory): void {
  server.registerTool(
    'kloakd_browser_open',
    {
      title: 'Open a browser',
      description:
        'Open a real browser on a Kloakd crawler (residential exit, gets past bot checks) and return the first look at the page: its visible buttons, links and fields, numbered. Drive it with kloakd_browser_act and close it with kloakd_browser_close; it also closes after idle_s without a step. Uses data from the Kloakd plan.',
      inputSchema: {
        start_url: z.string().url().optional().describe('Where the browser opens, including https://; a blank page when left out'),
        country: z.string().length(2).optional().describe('Exit country, ISO 3166 alpha-2 (for example "US", "DE")'),
        idle_s: z.number().int().min(30).max(300).default(120).describe('Close after this many seconds without a step'),
        deadline_s: z.number().int().min(60).max(900).default(600).describe('Close after this many seconds in all'),
        screenshot: screenshotField,
        robots_acknowledged_hosts: z
          .array(z.string())
          .optional()
          .describe('Hosts whose robots.txt stop the user has explicitly agreed to go past. Only set this after asking the user; never by default.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ start_url, country, idle_s, deadline_s, screenshot, robots_acknowledged_hosts }) =>
      call(getClient, undefined, async (t) => {
        const { status, body } = await t.requestWithStatus<SessionState>('POST', 'browser/sessions', {
          idle_s,
          deadline_s,
          ...(start_url && { start_url }),
          ...(country && { country: country.toUpperCase() }),
          ...(robots_acknowledged_hosts && { robots_acknowledged_hosts }),
        });
        const id = body.session_id ?? '';
        if (status === 202 || body.status === 'starting') {
          return { content: [{ type: 'text', text: `${stateText(id, body)}\nsession_id: ${id}` }], usage: false };
        }
        let look = body.page;
        if (screenshot) {
          // The open answer carries no screenshot: one look to get it.
          const r = await t.requestWithStatus<StepResult>('POST', path(id, '/actions'), { action: 'observe', screenshot: true });
          look = r.body.page ?? look;
        }
        return {
          content: lookContent(`Browser session open. session_id: ${id} (closes after ${idle_s} s without a step, ${deadline_s} s at most)`, look, DEFAULT_MAX_CHARS),
          usage: true,
        };
      }),
  );

  server.registerTool(
    'kloakd_browser_act',
    {
      title: 'Act in the browser',
      description:
        'One step in an open browser session, then a new look at the page. Actions: click (ref), type (ref, text, optional submit and clear), select (ref, value), press (key, e.g. "Enter", "Escape", "ArrowDown"), scroll (direction, or ref to bring an element into view), goto (url), back, wait (seconds, at most 10). ref is an element\'s number from the last look; numbers change with every look. Ask the user before a step that buys, sends, posts or deletes something.',
      inputSchema: {
        session_id: sessionField,
        action: z.enum(['click', 'type', 'select', 'press', 'scroll', 'goto', 'back', 'wait']),
        ref: z.number().int().min(1).optional().describe("The element's number from the last look (click, type, select; scroll to it)"),
        text: z.string().max(2000).optional().describe('type: the text to type'),
        submit: z.boolean().optional().describe('type: press Enter after typing'),
        clear: z.boolean().optional().describe('type: clear the field first (default true)'),
        value: z.string().optional().describe("select: the option's label or value"),
        key: z.string().max(40).optional().describe('press: the key, for example "Enter", "Tab", "Escape", "ArrowDown"'),
        direction: z.enum(['up', 'down']).optional().describe('scroll: up or down (default down)'),
        url: z.string().url().optional().describe('goto: the full URL, including https://'),
        seconds: z.number().gt(0).max(10).optional().describe('wait: seconds to wait, at most 10'),
        screenshot: screenshotField,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ session_id, action, screenshot, ...args }) =>
      call(getClient, session_id, async (t) => {
        const need: Record<string, keyof typeof args> = { click: 'ref', type: 'ref', select: 'ref', goto: 'url', press: 'key' };
        const missing = need[action];
        if (missing && args[missing] === undefined) {
          return { content: [{ type: 'text', text: `${action} needs ${missing}.` }], isError: true };
        }
        if (action === 'type' && args.text === undefined) return { content: [{ type: 'text', text: 'type needs text.' }], isError: true };
        if (action === 'select' && args.value === undefined) return { content: [{ type: 'text', text: 'select needs value.' }], isError: true };
        const step: Record<string, unknown> = { action, screenshot };
        for (const [k, v] of Object.entries(args)) if (v !== undefined) step[k] = v;
        const { body } = await t.requestWithStatus<StepResult>('POST', path(session_id, '/actions'), step);
        if (body.ok === false) {
          return {
            content: lookContent(`The ${action} step did not run: ${stepError(body.error)}.`, body.page, DEFAULT_MAX_CHARS),
            isError: true,
          };
        }
        return { content: lookContent(`Done: ${action}.`, body.page, DEFAULT_MAX_CHARS) };
      }),
  );

  server.registerTool(
    'kloakd_browser_observe',
    {
      title: 'Look at the browser page',
      description:
        "Look at an open browser session's page again: its URL, title and visible interactive elements, numbered afresh (earlier numbers no longer count). Also tells you if the session is still opening or has ended.",
      inputSchema: { session_id: sessionField, screenshot: screenshotField },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ session_id, screenshot }) =>
      call(getClient, session_id, async (t) => {
        const { body: state } = await t.requestWithStatus<SessionState>('GET', path(session_id));
        if (state.status !== 'ready') {
          return { content: [{ type: 'text', text: stateText(session_id, state) }], isError: state.status === 'failed' };
        }
        const { body } = await t.requestWithStatus<StepResult>('POST', path(session_id, '/actions'), { action: 'observe', screenshot });
        if (body.ok === false) {
          return { content: [{ type: 'text', text: `Could not look at the page: ${stepError(body.error)}.` }], isError: true };
        }
        return { content: lookContent(`Browser session ${session_id}.`, body.page, DEFAULT_MAX_CHARS) };
      }),
  );

  server.registerTool(
    'kloakd_browser_close',
    {
      title: 'Close the browser',
      description: 'Close a browser session when you are done, so it stops using the plan. Sessions also close by themselves after their idle time.',
      inputSchema: { session_id: sessionField },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ session_id }) =>
      call(getClient, session_id, async (t) => {
        let { body } = await t.requestWithStatus<SessionState>('DELETE', path(session_id));
        // The crawler answers the close step a moment before it marks the
        // session closed, so the DELETE can still read "ready": look again.
        for (let i = 0; i < CLOSE_CHECKS && (body.status === 'ready' || body.status === 'starting'); i++) {
          await sleep(CLOSE_CHECK_MS);
          body = (await t.requestWithStatus<SessionState>('GET', path(session_id))).body;
        }
        if (body.status === 'ready' || body.status === 'starting') {
          return { content: [{ type: 'text', text: `Asked browser session ${session_id} to close; it ends within its idle time if it has not already.` }] };
        }
        const how = body.status === 'failed' ? `it had failed: ${body.error ?? 'unknown reason'}` : `ended: ${body.ended ?? 'closed'}`;
        return { content: [{ type: 'text', text: `Browser session ${session_id} is closed (${how}).` }], usage: true };
      }),
  );
  server.registerTool(
    'kloakd_browser_sign_in',
    {
      title: 'Ask a person to sign in',
      description: `At a sign-in page (kind "password") or a one-time-code prompt (kind "code"), ask a person to sign in privately: they type the username and password, or the code, at ${DASHBOARD_SESSIONS_URL}; Kloakd types it into the page and you never see it. Never ask the user for a password or code in the chat. The first call finds the fields and asks; if no one has answered yet it returns a sign_in_id: tell the user where to sign in, then call again with that sign_in_id to wait more. When done, the new look is returned.`,
      inputSchema: {
        session_id: sessionField,
        kind: z.enum(['password', 'code']).default('password').describe('"password" for a username and password, "code" for a one-time code'),
        sign_in_id: z.string().max(64).regex(/^[A-Za-z0-9_-]+$/).optional().describe('Wait again for a sign-in already asked for'),
        wait_s: z.number().int().min(0).max(45).default(40).describe('How long this call waits for the person, at most 45 s'),
        link: z
          .boolean()
          .default(false)
          .describe('Also get a one-time link (10 minutes) the user opens to sign in, for a user with no Kloakd dashboard login. Give it only to the user whose account it is.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ session_id, kind, sign_in_id, wait_s, link }) =>
      call(getClient, session_id, async (t) => {
        const step: Record<string, unknown> = {
          action: 'sign_in',
          wait_s,
          ...(sign_in_id ? { sign_in_id } : { kind }),
          ...(link && { link: true }),
        };
        const { body } = await t.requestWithStatus<StepResult>('POST', path(session_id, '/actions'), step);
        const asked = body.needs_sign_in;
        if (asked) {
          const what = asked.kind === 'code' ? 'the one-time code' : 'their username and password';
          const where = body.sign_in_url
            ? `Give the user this one-time sign-in link (it works once, for about ${Math.max(1, Math.round(((body.link_expires_at ?? 0) - Date.now() / 1000) / 60))} minutes): ${body.sign_in_url}`
            : `Tell the user to open ${DASHBOARD_SESSIONS_URL}`;
          return {
            content: [
              {
                type: 'text',
                text:
                  `Waiting for a person to sign in to ${asked.domain}. ${where} and enter ${what} there (never in this chat). ` +
                  `Then call kloakd_browser_sign_in again with session_id ${session_id} and sign_in_id ${asked.sign_in_id}.\nsign_in_id: ${asked.sign_in_id}`,
              },
            ],
          };
        }
        if (body.ok === false) {
          return {
            content: lookContent(`The sign-in did not happen: ${stepError(body.error)}.`, body.page, DEFAULT_MAX_CHARS),
            isError: true,
          };
        }
        const s = body.signed_in;
        const filled = s ? (['username', 'password', 'code'] as const).filter((f) => s[f]).join(', ') : '';
        return {
          content: lookContent(
            `Signed in by a person: Kloakd typed the ${filled || 'fields'}${s?.submitted ? ' and submitted the form' : ''}. Check the page below to see whether the site accepted it.`,
            body.page,
            DEFAULT_MAX_CHARS,
          ),
        };
      }),
  );

  server.registerTool(
    'kloakd_browser_save_login',
    {
      title: 'Save the browser sign-in',
      description:
        "Keep this browser session's sign-in (its cookies, not any password) for the page's site as a saved Kloakd login, so later sessions and fetches can start signed in with its session_artifact_id. Call it once the page shows you are signed in.",
      inputSchema: {
        session_id: sessionField,
        url: z.string().url().optional().describe("The site to keep the sign-in for; the current page's when left out"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ session_id, url }) =>
      call(getClient, session_id, async (t) => {
        const { body } = await t.requestWithStatus<StepResult>('POST', path(session_id, '/actions'), {
          action: 'save_login',
          ...(url && { url }),
        });
        if (body.ok === false || !body.saved_login) {
          return { content: [{ type: 'text', text: `The sign-in was not saved: ${stepError(body.error)}.` }], isError: true };
        }
        const saved = body.saved_login;
        return {
          content: [
            {
              type: 'text',
              text: `Saved the sign-in for ${saved.domain ?? 'the site'}. session_artifact_id: ${saved.session_artifact_id}`,
            },
          ],
        };
      }),
  );
}
