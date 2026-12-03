# MCP wire check

Zero-dependency MIT GitHub Action and Python 3 CLI. It performs an unpaid, read-only check of one MCP Streamable HTTP endpoint.

The checker sends only these JSON-RPC methods:

1. `initialize`
2. `notifications/initialized` after a legacy initialize result
3. `tools/list`, following `nextCursor` until it is absent

It never sends `tools/call`, a wallet, a payment header, or usage telemetry.

## What it checks

1. Initialize handshake. The request offers a protocol version. The result must be a JSON-RPC 2.0 object with `protocolVersion`, `capabilities`, and `serverInfo.name`. Spec: https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle
2. Content type and envelope. A request response must be `application/json` or `text/event-stream`, and the body must be one JSON-RPC 2.0 object. Spec: https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
3. Session header. When the negotiated revision is not `2026-07-28`, `Mcp-Session-Id` must be visible ASCII (`0x21` to `0x7E`) if the server sends it, and it is echoed on later requests. A missing session that later requests demand is a failure. HTTP 404 on a session-bearing call retries initialize once.
4. Cursor loop. `tools/list` stops on a repeated `nextCursor` and on the page cap. A partial list is a failure, and the tools already read are kept. Spec: https://modelcontextprotocol.io/specification/2025-06-18/server/utilities/pagination
5. Schema hygiene. Each tool needs an object `inputSchema`. Boolean schemas are reported. A JSON-RPC `error.code` must be an integer in the defined set, the server range `-32099` to `-32000`, or an application code outside the reserved range `-32768` to `-32000`. Spec: https://www.jsonrpc.org/specification and https://modelcontextprotocol.io/specification/2025-06-18/server/tools

`2026-07-28` is stateless: the checker sends `tools/list` with `MCP-Protocol-Version`, `Mcp-Method`, and `_meta`, and it does not require `Mcp-Session-Id`. Spec: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http

If initialize is rejected with a supported modern version, the checker sends that stateless `tools/list` once. If a modern request is not a recognized modern result, it falls back to `initialize` with `2025-06-18`.

## Commons catalog

Every failure includes fix guidance and these URLs:

- https://neomorphic.io/commons/units.json
- https://neomorphic.io/lab/doctor/
- https://samedaydesk.com/start.md

When the loaded catalog contains the unit id for that finding, the report quotes that record's summary and action. If the id is absent, the report says so and does not invent an id. These ids are the ones this checker knows:

| Finding | Unit |
| --- | --- |
| Repeated tools/list cursor | `ku_9761069253ac84e80730082f848c2f71` |
| Page cap reached with `nextCursor` still set | `ku_879ba58f1398192f30b4c7e7d2946bc9` |
| Session id required but not returned | `ku_ace5a38661ce7026b33c4665577390f4` |
| HTTP 404 for a session-bearing call | `ku_876f08e4d7da2e881577fb00be994241` |
| HTTP 415 | `ku_2dac8448eaf492042bd171514af2c75a` |
| HTTP 406 | `ku_7fa1b7087eb311694969f9b3092574c9` |
| Protocol version header rejected | `ku_cb768857c9c21381520e866b80f1aa60` |
| Boolean JSON Schema | `ku_66fef3232ff2023bba503699407767c4` |

## Run

```bash
python3 actions/mcp-wire-check/mcp_wire_check.py --url https://example.com/mcp --json
```

`https://example.com/mcp` is a placeholder, not a claim that this host speaks MCP.

`--json` prints the report. `--annotations` prints GitHub `::error::` and `::warning::` lines. `--strict` makes warnings fail. `--no-units` skips the catalog fetch. `--units-file` reads a local catalog. Exit 0 means no errors, exit 1 means a failed check, and exit 2 means the arguments were not usable.

Public HTTP is refused. Loopback HTTP is allowed so a local fixture can run. Private, link-local, and reserved addresses are refused.

```yaml
- uses: epistemedeus/x402-data-gateway-skills/actions/mcp-wire-check@MAIN_OR_TAG
  with:
    url: https://example.com/mcp
```

Replace `MAIN_OR_TAG` with the ref that contains this action. This file does not publish a Marketplace listing.

Contact: contact@neomorphic.io
