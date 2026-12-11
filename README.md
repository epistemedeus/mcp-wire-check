# MCP wire check

[![SameDayDesk Wire score for agents.samedaydesk.com](https://samedaydesk.com/api/wire-repair/badge.svg?url=https%3A%2F%2Fagents.samedaydesk.com)](https://samedaydesk.com)

[![MCP Tool Budget](https://api.neomorphic.io/api/lab/v1/mcp-budget-badge.svg?url=https%3A%2F%2Fagents.samedaydesk.com%2Fmcp%2Fcompact)](https://api.neomorphic.io/api/lab/v1/mcp-budget?url=https%3A%2F%2Fagents.samedaydesk.com%2Fmcp%2Fcompact)

Zero-dependency Node 22 GitHub Action. It scores one public HTTPS URL from 0 to 100 and writes a grade from A to F. That audit sends GET only. It does not send cookies or authorization headers. Set `mcp-url` to also measure an MCP `tools/list`. That probe sends `initialize`, the initialized notification, and `tools/list`. It does not send cookies, tokens, or `tools/call`.

The Marketplace listing stays under the name `MCP wire check`, which is the name already published at [github.com/marketplace/actions/mcp-wire-check](https://github.com/marketplace/actions/mcp-wire-check). [Wire Check lab](https://neomorphic.io/lab/wire-check). [SameDayDesk](https://samedaydesk.com).

Release `v0.1.0` is still the published action. It runs the Python `initialize` and `tools/list` checker. Those files are in [protocol/](protocol/) on this branch, and they remain at the repository root on tag `v0.1.0`. This root action does not replace that tag.

## Checks

| Check | Points | Pass |
| --- | --- | --- |
| Origin | 15 | Browser GET returns HTTP 2xx, or HTTP 402 |
| AI bots | 25 | GPTBot, ClaudeBot, and PerplexityBot are allowed. A Cloudflare or WAF HTTP 403 fails this check. |
| llms.txt | 15 | `/llms.txt` returns non-empty text. This path follows at most 3 redirects (`301`, `302`, `307`, `308`). Each hop is checked with the public-address guard before a socket opens. |
| llms.txt size | 0, or -15 | HTTP 200 at or under 100,000 bytes, measured on the final response after those redirects. A larger file fails `llms_txt_oversized` and subtracts 15. A missing file stays on `llms_txt`. |
| MCP server card | 15 | `/.well-known/mcp/server-card.json` returns a JSON object |
| AI catalog | 10 | `/.well-known/ai-catalog.json` returns a JSON object |
| A2A agent card | 10 | `/.well-known/agent-card.json` returns a JSON object |
| x402 or MPP | 10 | HTTP 402, a payment header, or `/.well-known/x402` JSON |
| Bare HTTP 402 | 0 | Pass unless a probed route returns HTTP 402 with no `PAYMENT-REQUIRED` header, no `WWW-Authenticate` payment challenge, and no JSON payment requirements body (an x402 `accepts` array or an MPP challenge). That failure is `bare_402`. |

Grades: A at 90, B at 80, C at 70, D at 60, F below 60. `fail-below: 0` records the score and does not fail the step. A refused URL exits 2 and does not send the request.

The runner measures `/llms.txt` in bytes. HTTP 200 over 100,000 bytes is context-bloat: keep `/llms.txt` as a compact index under 100 KB and put verbose docs at `/llms-full.txt`. That failure subtracts 15 points from the score. The repair is Hand one job to AI, 149 USD. `/llms.txt` is the only read that follows redirects, and only `301`, `302`, `307`, and `308`, at most 3 times. A redirect to a private, loopback, metadata, or non-http(s) target is refused before a socket opens. Origin, bot, card, catalog, and payment reads do not follow redirects.

A bare HTTP 402 has no `PAYMENT-REQUIRED` header, no `WWW-Authenticate` payment challenge, and no JSON payment requirements body. Do not sign that response. The comment maps `bare_402` to Get paid by AI agents, 499 USD. The runner does not measure payment-header byte length. Use the diagnosis URL when a payment header is present and over the byte budget, when CORS omits that header, or when the Bazaar extension is missing (999 USD).

## Repairs

The step summary links to `https://samedaydesk.com/api/wire-repair/diagnose?url=` plus the URL under test. These are the published repairs that diagnosis can recommend:

| Signal | Repair | Price | Checkout |
| --- | --- | --- | --- |
| GPTBot, ClaudeBot, or PerplexityBot HTTP 403, a missing agent card, or `/llms.txt` over 100,000 bytes | Hand one job to AI | 149 USD | https://samedaydesk.com/checkout?offer=agent_workflow |
| Missing `/llms.txt`, missing MCP server card, missing AI catalog, or HTTP 404 or 5xx | One line for your customers' AI | 249 USD | https://samedaydesk.com/care/buy?offer=agent_front_door |
| HTTP 401 or a sign-in wall | Put your app inside ChatGPT and Claude | 349 USD | https://samedaydesk.com/checkout?offer=agent_mcp_server |
| Bare HTTP 402, a `PAYMENT-REQUIRED` header over 6500 bytes, a header block over 8192 bytes, or that header missing from `Access-Control-Expose-Headers` | Get paid by AI agents | 499 USD | https://samedaydesk.com/care/buy?offer=machine_payment_route |
| Payment challenge without the Bazaar extension | A shop AI agents can buy from | 999 USD | https://samedaydesk.com/care/buy?offer=agent_storefront |
| Every check passed | Keep it working | 100 USD a month | https://samedaydesk.com/care/buy?offer=keep_it_working |

## Use

After a `v1.0.0` Marketplace release, pin that tag:

```yaml
- uses: epistemedeus/mcp-wire-check@v1.0.0
  with:
    url: https://example.com
    fail-below: "0"
```

`https://example.com` is a placeholder. The runner needs Node 22 on `PATH`. `ubuntu-24.04` with `actions/setup-node` at Node 22 provides it.

Until that tag exists, `epistemedeus/mcp-wire-check@v0.1.0` is the Python checker from the published release. Do not point a workflow at `@main` for the old inputs (`protocol_version`, `timeout_seconds`, `max_pages`, `strict`, `units_url`, `report_to_commons`). This root action does not accept them.

## MCP Budget badge

`mcp-url` is optional. Omit it and the score, grade, and checks stay the same. When you set it, the action posts MCP `initialize`, the initialized notification, and `tools/list` (JSON or SSE `data:` frames), counts tools, and counts write-shaped names. Estimated tokens are the UTF-8 size of the tool list divided by 4, rounded up.

Grades: `compact` at 1500 tokens or fewer, `lean` at 4000 or fewer, `heavy` at 10000 or fewer, `bloated` above that. Write tools match a name segment: create, update, delete, send, post, put, patch, remove, charge, or pay. A match is a hint, not proof of a write.

Outputs: `mcp_tool_count`, `mcp_write_tool_count`, `mcp_estimated_tokens`, `mcp_grade`, `mcp_badge_url`, and `pr_comment_markdown`. On GitHub Actions the same Markdown is appended to the step summary. The badge image is ready to embed. It loads from `api.neomorphic.io` using those counts, and the image links to the live audit.

Example badge for 3 tools, 0 write tools, and 850 tokens:

[![MCP Tool Budget](https://api.neomorphic.io/api/lab/v1/mcp-budget-badge.svg?tools=3&write=0&tokens=850)](https://api.neomorphic.io/api/lab/v1/mcp-budget?url=https%3A%2F%2Fexample.com%2Fmcp)

Tag `v0.1.0` does not read `mcp-url`. Use `@main` until the `v1.0.0` release, then pin that tag.

## Pull request comment

`comment` defaults to false, so a workflow that omits it stays quiet. On a pull request, these three lines post one comment and update that same comment on the next run. The sticky marker is `<!-- mcp-wire-check -->`. The job needs `pull-requests: write`. A missing token, a workflow that is not a `pull_request`, or a token without that permission skips the comment and does not fail the job.

```yaml
url: https://example.com
mcp-url: https://example.com/mcp
comment: "true"
```

The comment is an audit table for `llms.txt`, `bare_402`, and the other wire checks. Each failing row links the published SameDayDesk repair above. A clean run links Keep it working at $100/mo. When `mcp-url` is set, the same comment embeds the MCP Budget badge and the token breakdown. Every comment also links the leaderboard at `https://neomorphic.io/lab/leaderboard/?src=wire-check`. `pr_comment_markdown` remains the MCP Budget block on its own, for a workflow that still wants to post that block itself.

```yaml
name: wire

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
        with:
          persist-credentials: false
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce
        with:
          node-version: 22
      - uses: epistemedeus/mcp-wire-check@main
        with:
          url: https://example.com
          mcp-url: https://example.com/mcp
          comment: "true"
```

`https://example.com` and `https://example.com/mcp` are placeholders. `pr_comment_markdown` looks like this:

```markdown
[![MCP Tool Budget](https://api.neomorphic.io/api/lab/v1/mcp-budget-badge.svg?tools=3&write=0&tokens=850)](https://api.neomorphic.io/api/lab/v1/mcp-budget?url=https%3A%2F%2Fexample.com%2Fmcp)
```

The image link opens the live audit. The comment also links the [MCP tool budget actor](https://apify.com/epistemedeus/mcp-tool-budget).

Local run, with the same URL audit the action requires:

```bash
INPUT_URL=https://example.com node run.mjs --mcp-url https://example.com/mcp
```

Badge for any public host, with the host URL encoded in `url`:

```markdown
[![SameDayDesk Wire](https://samedaydesk.com/api/wire-repair/badge.svg?url=https%3A%2F%2Fexample.com)](https://samedaydesk.com)
```

## Publish the next Marketplace release

Merging this branch does not change the live listing. GitHub reads the published release, and the publish checkbox is only on the release form. The Releases API cannot set it. Publishing asks for two-factor authentication.

1. Merge this pull request into `main`.
2. Open the draft release from the `action.yml` banner, or open https://github.com/epistemedeus/mcp-wire-check/releases/new.
3. Create tag `v1.0.0` on `main`. Leave tag `v0.1.0` on `b1bd52d7d8a2f41f021d7a789ea0168e3035f364`.
4. Check **Publish this Action to the GitHub Marketplace**. If the checkbox is disabled, accept the Marketplace Developer Agreement from the link on that form.
5. Primary category: Code quality. Optional second category: Continuous integration. Use the labels the form actually shows.
6. Publish the release.
7. Confirm https://github.com/marketplace/actions/mcp-wire-check still returns HTTP 200 and the description matches this `action.yml`.

Do not rename the action. The listing is bound to `name: MCP wire check`. A different name is a different Marketplace page, and https://github.com/marketplace/actions/wire-check is a separate slug.

Local check:

```bash
node --test test/run.test.mjs
```

Upstream runner: `epistemedeus/x402-data-gateway-skills` `actions/wire-check` at `45a86be921d16f2a4a33beaccbbe7c6ce8601ce8`.

Contact: contact@neomorphic.io
