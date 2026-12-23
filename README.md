# Kloakd MCP server

The official [Model Context Protocol](https://modelcontextprotocol.io) server for [Kloakd](https://kloakd.dev). It lets an AI agent (Claude, Cursor, VS Code, Windsurf, Cline, ChatGPT and others) fetch, read, extract and crawl websites, including sites protected by bot checks.

- **Free to install.** Calls use your Kloakd plan, measured in GB of data. No limits on pages, crawl settings or concurrency; fair use applies.
- **Free plan:** 0.5 GB for 30 days, no card. Paid plans from $29 a month. See [pricing](https://kloakd.dev/pricing).
- **Same engine as the API.** Every tool is one Kloakd API call: bot-check bypass, residential exits, browser fingerprints and real browsers run on Kloakd's side, with nothing to configure.
- Every result ends with the GB used and left on your plan.

## Tools

| Tool | What it does |
| --- | --- |
| `kloakd_fetch` | Fetch one page (text or HTML), getting past bot checks where needed |
| `kloakd_read` | A page's main content as clean text |
| `kloakd_extract` | Structured records from a page; name the fields, CSS selectors optional |
| `kloakd_map_site` | A site's URLs grouped by section |
| `kloakd_estimate_crawl` | Pages and GB a crawl (or crawl-and-extract, with `fields`) would use, before it runs |
| `kloakd_start_crawl` | Start a background crawl; optional `max_data_mb` cap |
| `kloakd_crawl_status` | A crawl's progress and data used |
| `kloakd_crawl_pages` | A crawl's pages, a page at a time |
| `kloakd_cancel_crawl` | Stop a running crawl |
| `kloakd_usage` | Your plan, GB used and GB left |
| `kloakd_start_crawl_extract` | Crawl a site and extract records from every page |
| `kloakd_crawl_extract_status` | A crawl-and-extract job's progress, records and data used |
| `kloakd_crawl_extract_results` | A crawl-and-extract job's records, a page at a time |
| `kloakd_batch_extract` | Extract records from a list of URLs in one job |
| `kloakd_batch_status` | A batch's progress and what each URL extracted |
| `kloakd_cancel_job` | Stop a crawl-and-extract job or a batch |
| `kloakd_extract_html` | Extract records from HTML you already have, without fetching again |
| `kloakd_site_apis` | The JSON APIs found behind a page, and their records |
| `kloakd_site_profile` | What protects a site (bot-check vendors) and the technology it uses |

### Browser tools (early access, off by default)

A real browser on a Kloakd crawler that the agent drives one step at a time. Each look lists the page's visible buttons, links and fields, numbered; the agent acts on an element by its number. These tools appear only when `KLOAKD_BROWSER_TOOLS=1` is set (or `BROWSER_TOOLS = "true"` on the hosted server) and the account has browser sessions.

| Tool | What it does |
| --- | --- |
| `kloakd_browser_open` | Open a browser (optionally at a URL and in a country, with a saved profile so it starts signed in, the user's own allowed or blocked sites and steps that wait for a person) and return the first look |
| `kloakd_browser_act` | One step on an element by number or selector: click, hover, type, fill, select, press a key, scroll, drag, click at a point, upload files, print the page as a PDF, go to a URL, back or wait; answers page boxes; reports downloads and new tabs; returns the new look. A step that pays or deletes waits for a person's approval in the dashboard |
| `kloakd_browser_observe` | Look at the page again (optionally with a screenshot), or see whether the session is opening or has ended |
| `kloakd_browser_close` | Close the session; it also closes by itself after its idle time |
| `kloakd_browser_sign_in` | At a sign-in or code prompt, ask a person to sign in privately at app.kloakd.dev/browser-sessions; Kloakd types it into the page and the agent never sees the password or code |
| `kloakd_browser_save_login` | Keep the session's sign-in (cookies, never a password) as a saved login for later sessions and fetches |
| `kloakd_browser_sleep` | Pause a session without losing its place; no minutes are used while it sleeps |
| `kloakd_browser_wake` | Wake a sleeping session where it was, still signed in |
| `kloakd_browser_profiles` | List the account's saved browser profiles (names and last address, never a cookie) |

## Get an API key

Sign up at [app.kloakd.dev](https://app.kloakd.dev) and create a key under **Settings > API keys**.

## Install

### Hosted (no install)

Server URL: `https://mcp.kloakd.dev/mcp`, with the header `Authorization: Bearer YOUR_KLOAKD_API_KEY`.

**Claude Code**

```bash
claude mcp add --transport http kloakd https://mcp.kloakd.dev/mcp --header "Authorization: Bearer YOUR_KLOAKD_API_KEY"
```

**Cursor** (`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "kloakd": {
      "url": "https://mcp.kloakd.dev/mcp",
      "headers": { "Authorization": "Bearer YOUR_KLOAKD_API_KEY" }
    }
  }
}
```

### Local (npx)

Needs Node.js 18 or later.

**Claude Desktop** (`claude_desktop_config.json`), **Cursor**, **Windsurf**, **Cline**:

```json
{
  "mcpServers": {
    "kloakd": {
      "command": "npx",
      "args": ["-y", "kloakd-mcp"],
      "env": { "KLOAKD_API_KEY": "YOUR_KLOAKD_API_KEY" }
    }
  }
}
```

**Claude Code**

```bash
claude mcp add kloakd --env KLOAKD_API_KEY=YOUR_KLOAKD_API_KEY -- npx -y kloakd-mcp
```

**VS Code** (`.vscode/mcp.json`)

```json
{
  "inputs": [{ "type": "promptString", "id": "kloakd-key", "description": "Kloakd API key", "password": true }],
  "servers": {
    "kloakd": {
      "command": "npx",
      "args": ["-y", "kloakd-mcp"],
      "env": { "KLOAKD_API_KEY": "${input:kloakd-key}" }
    }
  }
}
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `KLOAKD_API_KEY` | (required) | Your Kloakd API key |
| `KLOAKD_BASE_URL` | `https://api.kloakd.dev` | API origin, for testing |
| `KLOAKD_BROWSER_TOOLS` | off | `1` adds the browser tools (early access) |

## robots.txt

Kloakd respects robots.txt by default. When a site's robots.txt stops a request, the tool asks the agent to check with you. It goes past the stop only if you agree, by naming the host in `robots_acknowledged_hosts`; Kloakd records that acknowledgement under its [Terms](https://kloakd.dev/terms).

## Privacy

The server keeps no data. It sends your requests to the Kloakd API with your key, and returns the results to your agent. Fetched pages, usage and account data are handled under the [Kloakd privacy policy](https://kloakd.dev/privacy). Questions: support@kloakd.dev.

## Development

```bash
npm install
npm test          # unit tests with a fake API
npm run build     # dist/stdio.js
npm run inspect   # MCP Inspector against the local build
npx wrangler dev  # the hosted server locally
```

`src/server.ts` holds the tools; `src/stdio.ts` is the npm entry point and `src/worker.ts` is the Cloudflare Worker behind `mcp.kloakd.dev`.

## License

MIT
