#!/usr/bin/env python3
"""Unpaid read-only MCP Streamable HTTP wire check.

Sends initialize, notifications/initialized, and tools/list. Never sends
tools/call, never attaches a wallet, and never sends payment headers.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
import socket
import sys
import urllib.error
import urllib.request
from urllib.parse import urlsplit

CHECKER = "mcp-wire-check"
VERSION = "0.1.0"
CONTACT = "contact@neomorphic.io"
USER_AGENT = f"{CHECKER}/{VERSION} (unpaid read-only; {CONTACT})"

DEFAULT_PROTOCOL = "2025-06-18"
LEGACY_VERSIONS = ("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25")
MODERN_VERSIONS = ("2026-07-28",)
KNOWN_VERSIONS = LEGACY_VERSIONS + MODERN_VERSIONS

UNITS_URL = "https://neomorphic.io/commons/units.json"
LAB_DOCTOR_URL = "https://neomorphic.io/lab/doctor/"
ESCALATION_URL = "https://samedaydesk.com/start.md"
REMEDIATION = (
    "Remediation: compare this finding with https://neomorphic.io/commons/units.json. "
    f"Diagnostic walkthrough: {LAB_DOCTOR_URL}. "
    f"Optional escalation: {ESCALATION_URL}."
)

SPEC_TRANSPORT = "https://modelcontextprotocol.io/specification/2025-06-18/basic/transports"
SPEC_LIFECYCLE = "https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle"
SPEC_TOOLS = "https://modelcontextprotocol.io/specification/2025-06-18/server/tools"
SPEC_PAGINATION = "https://modelcontextprotocol.io/specification/2025-06-18/server/utilities/pagination"
SPEC_JSONRPC = "https://www.jsonrpc.org/specification"
SPEC_MODERN_TRANSPORT = "https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http"
SPEC_MODERN_VERSIONING = "https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning"
SPEC_MODERN_TOOLS = "https://modelcontextprotocol.io/specification/2026-07-28/server/tools"

# Commons unit ids verified against units.json in the authoring session.
# Fix text is copied from the loaded catalog. It is never invented here.
UNIT_DUPLICATE_CURSOR = "ku_9761069253ac84e80730082f848c2f71"
UNIT_PAGINATION_CAP = "ku_879ba58f1398192f30b4c7e7d2946bc9"
UNIT_SESSION_REQUIRED = "ku_ace5a38661ce7026b33c4665577390f4"
UNIT_SESSION_NOT_FOUND = "ku_876f08e4d7da2e881577fb00be994241"
UNIT_CONTENT_TYPE_415 = "ku_2dac8448eaf492042bd171514af2c75a"
UNIT_ACCEPT_406 = "ku_7fa1b7087eb311694969f9b3092574c9"
UNIT_PROTOCOL_HEADER = "ku_cb768857c9c21381520e866b80f1aa60"
UNIT_BOOLEAN_SCHEMA = "ku_66fef3232ff2023bba503699407767c4"

JSONRPC_DEFINED = {-32700, -32600, -32601, -32602, -32603}
ALLOWED_RPC = {"initialize", "notifications/initialized", "tools/list"}
MAX_BODY_DEFAULT = 1_500_000
MAX_PAGES_CAP = 50


class UsageError(Exception):
    pass


def remediation_for(unit_id, units):
    text = REMEDIATION
    unit = None
    if unit_id:
        record = (units or {}).get(unit_id)
        if record:
            insight = record.get("insight") if isinstance(record, dict) else None
            summary = ""
            action = ""
            if isinstance(insight, dict):
                summary = insight.get("summary") or ""
                action = insight.get("action") or ""
            unit = {
                "id": unit_id,
                "summary": summary if isinstance(summary, str) else "",
                "action": action if isinstance(action, str) else "",
                "catalogMatch": True,
            }
        else:
            unit = {"id": unit_id, "summary": "", "action": "", "catalogMatch": False}
            text += (
                f" Expected commons unit {unit_id} was not in the loaded catalog."
                " No fix text was invented."
            )
    else:
        text += " No commons unit id was matched to this finding. No id was invented."
    return text, unit


def add_finding(report, severity, code, message, spec, unit_id=None):
    remediation, unit = remediation_for(unit_id, report.get("unitsCatalog"))
    report["findings"].append(
        {
            "severity": severity,
            "code": code,
            "message": message,
            "spec": list(spec),
            "remediation": remediation,
            "unit": unit,
        }
    )


def load_units(path=None, url=None, timeout=20, max_bytes=2_000_000):
    if path:
        with open(path, "r", encoding="utf-8") as handle:
            payload = handle.read(max_bytes + 1)
        if len(payload) > max_bytes:
            raise UsageError("units file is larger than the read limit")
        data = json.loads(payload)
    elif url:
        guard_url(url, allow_http=False)
        http, error = http_request(
            "GET",
            url,
            None,
            {"Accept": "application/json", "User-Agent": USER_AGENT},
            timeout,
            max_bytes,
        )
        if error or http is None:
            raise UsageError(f"units fetch failed: {error}")
        if http["status"] != 200:
            raise UsageError(f"units fetch returned HTTP {http['status']}")
        data = json.loads(http["body"].decode("utf-8"))
    else:
        return {}
    records = data.get("data") if isinstance(data, dict) else data
    if not isinstance(records, list):
        raise UsageError("units catalog does not contain a data array")
    loaded = {}
    for record in records:
        if isinstance(record, dict) and isinstance(record.get("id"), str):
            loaded[record["id"]] = record
    return loaded


def media_type(value):
    if not value:
        return ""
    return value.split(";", 1)[0].strip().lower()


def header_values(pairs, name):
    want = name.lower()
    return [value for key, value in pairs if key.lower() == want]


def is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def jsonrpc_code_problem(code):
    """Return a problem string when code is not a JSON-RPC 2.0 code.

    Defined codes and the server-error range -32099 through -32000 are valid.
    Other integers from -32768 through -32000 are reserved. Every other
    integer is an application code and is valid. Booleans are not integers.
    """
    if not is_int(code):
        return "error.code is not an integer"
    if code in JSONRPC_DEFINED or -32099 <= code <= -32000:
        return None
    if -32768 <= code <= -32000:
        return f"error.code {code} is reserved by JSON-RPC 2.0 and is not a defined code"
    return None


def parse_sse(text):
    messages = []
    data_lines = []

    def flush():
        if not data_lines:
            return
        raw = "\n".join(data_lines)
        data_lines.clear()
        try:
            messages.append(json.loads(raw))
        except json.JSONDecodeError:
            messages.append({"_unparsed": raw[:500]})

    for line in text.splitlines():
        if line == "":
            flush()
        elif line.startswith("data:"):
            data_lines.append(line[5:].lstrip(" "))
    flush()
    return messages


def select_message(messages, request_id):
    exact = []
    coerced = []
    for message in messages:
        if not isinstance(message, dict) or "_unparsed" in message:
            continue
        if "result" not in message and "error" not in message:
            continue
        if message.get("id") == request_id:
            exact.append(message)
        elif message.get("id") == str(request_id):
            coerced.append(message)
    if exact:
        return exact[-1], False
    if coerced:
        return coerced[-1], True
    return None, False


def decode_rpc(http, request_id):
    """Return (message, notes). notes is a list of (severity, code, message, spec, unit)."""
    notes = []
    body = http["body"]
    content = media_type(header_values(http["headers"], "content-type")[0] if header_values(http["headers"], "content-type") else "")
    if http["status"] == 202 and not body.strip():
        return None, notes
    if not body.strip():
        notes.append(("error", "empty_body", f"HTTP {http['status']} returned an empty body for a JSON-RPC request.", [SPEC_TRANSPORT], None))
        return None, notes
    messages = []
    parsed_as = None
    if content == "text/event-stream":
        messages = parse_sse(body.decode("utf-8", "replace"))
        parsed_as = "sse"
    else:
        try:
            payload = json.loads(body.decode("utf-8"))
        except json.JSONDecodeError as exc:
            notes.append(("error", "malformed_json", f"Response body is not JSON ({exc.msg} at position {exc.pos}).", [SPEC_JSONRPC], None))
            return None, notes
        if isinstance(payload, list):
            notes.append(("error", "jsonrpc_batch", "The response is a JSON array. MCP Streamable HTTP uses one JSON-RPC object, not a batch.", [SPEC_TRANSPORT, SPEC_JSONRPC], None))
            return None, notes
        if not isinstance(payload, dict):
            notes.append(("error", "jsonrpc_envelope", "The JSON body is not an object.", [SPEC_JSONRPC], None))
            return None, notes
        messages = [payload]
        parsed_as = "json"
        if content not in {"application/json", "text/event-stream"}:
            notes.append((
                "error",
                "content_type",
                f"Content-Type is {content or 'missing'}. A JSON-RPC request response must be application/json or text/event-stream. The JSON object was still read.",
                [SPEC_TRANSPORT],
                None,
            ))
    if content == "text/event-stream":
        pass
    elif parsed_as == "json" and content == "application/json":
        pass
    message, coerced = select_message(messages, request_id)
    if message is None:
        unparsed = [item.get("_unparsed") for item in messages if isinstance(item, dict) and item.get("_unparsed")]
        detail = " No JSON-RPC response for this request id was found."
        if unparsed:
            detail += " An SSE data line was not JSON."
        notes.append(("error", "jsonrpc_response_missing", f"HTTP {http['status']} did not include a JSON-RPC response for id {request_id}.{detail}", [SPEC_TRANSPORT, SPEC_JSONRPC], None))
        return None, notes
    if coerced:
        notes.append(("warning", "jsonrpc_id_type", f"The response id was the string {message.get('id')!r} for numeric request id {request_id}. It was accepted so the rest of the check could continue.", [SPEC_JSONRPC], None))
    if message.get("jsonrpc") != "2.0":
        notes.append(("error", "jsonrpc_version", "The JSON-RPC envelope does not set jsonrpc to \"2.0\".", [SPEC_JSONRPC], None))
    has_result = "result" in message
    has_error = "error" in message
    if has_result and has_error:
        notes.append(("error", "jsonrpc_envelope", "The response contains both result and error.", [SPEC_JSONRPC], None))
    if not has_result and not has_error:
        notes.append(("error", "jsonrpc_envelope", "The response contains neither result nor error.", [SPEC_JSONRPC], None))
    if has_error:
        problem = validate_error_object(message.get("error"))
        if problem:
            notes.append(("error", "invalid_jsonrpc_error_code", problem, [SPEC_JSONRPC], None))
    return message, notes


def validate_error_object(error):
    if not isinstance(error, dict):
        return "The JSON-RPC error member is not an object."
    problem = jsonrpc_code_problem(error.get("code"))
    if problem:
        return problem
    if not isinstance(error.get("message"), str):
        return "The JSON-RPC error object has no string message."
    return None


def session_problem(value):
    if not isinstance(value, str) or value == "":
        return "Mcp-Session-Id is empty."
    for character in value:
        code = ord(character)
        if code < 0x21 or code > 0x7E:
            return "Mcp-Session-Id contains a character outside visible ASCII 0x21 to 0x7E."
    return None


def address_blocked(hostname):
    try:
        infos = socket.getaddrinfo(hostname, None)
    except socket.gaierror as exc:
        return f"DNS lookup failed: {exc}"
    ips = []
    for info in infos:
        ip = info[4][0]
        if ip.startswith("::ffff:"):
            ip = ip.split(":", 3)[-1]
        try:
            parsed = ipaddress.ip_address(ip.split("%", 1)[0])
        except ValueError:
            return f"Unreadable address {ip}."
        ips.append(parsed)
    if not ips:
        return "DNS returned no addresses."
    if all(ip.is_loopback for ip in ips):
        return None
    if any(ip.is_private or ip.is_link_local or ip.is_reserved or ip.is_multicast or ip.is_unspecified or ip.is_loopback for ip in ips):
        return "The host resolves to a loopback, private, link-local, or reserved address. This check does not send to that address."
    return None


def guard_url(url, allow_http):
    parsed = urlsplit(url)
    if parsed.scheme not in {"https", "http"} or not parsed.hostname:
        raise UsageError("The URL needs an http or https host.")
    if parsed.username or parsed.password:
        raise UsageError("The URL must not contain userinfo.")
    if parsed.scheme == "http":
        try:
            infos = socket.getaddrinfo(parsed.hostname, None)
        except socket.gaierror as exc:
            raise UsageError(f"DNS lookup failed: {exc}") from exc
        loopback = True
        for info in infos:
            ip = ipaddress.ip_address(info[4][0].split("%", 1)[0].removeprefix("::ffff:"))
            if not ip.is_loopback:
                loopback = False
        if not (loopback or allow_http):
            raise UsageError("Public checks use https. HTTP is allowed only for a loopback fixture, or with --allow-http.")
    blocked = address_blocked(parsed.hostname)
    if blocked:
        raise UsageError(blocked)
    return parsed


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def http_request(method, url, body, headers, timeout, max_bytes, allow_private=False):
    current = url
    payload = body
    verb = method
    opener = urllib.request.build_opener(_NoRedirect)
    last_error = None
    for _hop in range(6):
        data = payload if verb in {"POST", "PUT"} else None
        request = urllib.request.Request(current, data=data, headers=headers, method=verb)
        try:
            with opener.open(request, timeout=timeout) as response:
                status = response.status
                reason = response.reason or ""
                pairs = list(response.headers.items())
                raw = response.read(max_bytes + 1)
                truncated = len(raw) > max_bytes
                return {
                    "status": status,
                    "reason": reason,
                    "headers": pairs,
                    "body": raw[:max_bytes],
                    "truncated": truncated,
                    "url": current,
                }, None
        except urllib.error.HTTPError as exc:
            pairs = list(exc.headers.items()) if exc.headers else []
            raw = exc.read(max_bytes + 1) if exc.fp else b""
            location = ""
            for key, value in pairs:
                if key.lower() == "location":
                    location = value
                    break
            if exc.code in {301, 302, 303, 307, 308} and location:
                next_url = urllib.request.urljoin(current, location)
                parsed = urlsplit(next_url)
                if parsed.scheme not in {"https", "http"}:
                    return None, "Redirect target is not http or https."
                if not allow_private:
                    blocked = address_blocked(parsed.hostname or "")
                    if blocked:
                        return None, blocked
                if exc.code in {301, 302, 303} and verb == "POST":
                    return {
                        "status": exc.code,
                        "reason": exc.reason or "",
                        "headers": pairs,
                        "body": raw[:max_bytes],
                        "truncated": len(raw) > max_bytes,
                        "url": current,
                    }, None
                current = next_url
                if exc.code in {301, 302, 303}:
                    verb = "GET"
                    payload = None
                continue
            return {
                "status": exc.code,
                "reason": exc.reason or "",
                "headers": pairs,
                "body": raw[:max_bytes],
                "truncated": len(raw) > max_bytes,
                "url": current,
            }, None
        except Exception as exc:  # noqa: BLE001 - transport failures become findings
            last_error = str(exc)
            break
    return None, last_error or "Too many redirects."


def base_headers(session, protocol_version, include_protocol_header):
    headers = {
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
    }
    if include_protocol_header and protocol_version:
        headers["MCP-Protocol-Version"] = protocol_version
    if session:
        headers["Mcp-Session-Id"] = session
    return headers


def modern_meta(protocol_version):
    return {
        "io.modelcontextprotocol/protocolVersion": protocol_version,
        "io.modelcontextprotocol/clientInfo": {"name": CHECKER, "version": VERSION},
        "io.modelcontextprotocol/clientCapabilities": {},
    }


def post_rpc(report, url, payload, headers, timeout, max_bytes):
    encoded = json.dumps(payload).encode("utf-8")
    http, error = http_request("POST", url, encoded, headers, timeout, max_bytes)
    method = payload.get("method")
    if method not in ALLOWED_RPC:
        raise RuntimeError(f"refusing to send {method}")
    entry = {"rpcMethod": method, "httpStatus": None if http is None else http["status"], "contentType": None}
    if http is not None:
        values = header_values(http["headers"], "content-type")
        entry["contentType"] = values[0] if values else ""
        if http["truncated"]:
            add_finding(report, "error", "body_too_large", "The response body exceeded the read limit and was truncated.", [SPEC_TRANSPORT])
    report["calls"].append(entry)
    if error or http is None:
        add_finding(report, "error", "transport", f"{method} failed before a response: {error}", [SPEC_TRANSPORT])
        return None
    return http


def apply_notes(report, notes):
    for severity, code, message, spec, unit_id in notes:
        add_finding(report, severity, code, message, spec, unit_id)


def status_finding(report, http, method):
    status = http["status"]
    if status == 406:
        add_finding(
            report,
            "error",
            "accept_not_acceptable",
            "The server returned HTTP 406. The request Accept header listed application/json and text/event-stream.",
            [SPEC_TRANSPORT],
            UNIT_ACCEPT_406,
        )
        return True
    if status == 415:
        add_finding(
            report,
            "error",
            "unsupported_media_type",
            "The server returned HTTP 415. The request Content-Type was application/json.",
            [SPEC_TRANSPORT],
            UNIT_CONTENT_TYPE_415,
        )
        return True
    if status in {401, 403}:
        add_finding(
            report,
            "error",
            "auth_required",
            f"{method} returned HTTP {status}. This check sent no Authorization header and no payment header.",
            [SPEC_TRANSPORT],
        )
        return True
    return False


def supported_versions(message):
    if not isinstance(message, dict):
        return []
    error = message.get("error")
    if not isinstance(error, dict):
        return []
    data = error.get("data")
    if not isinstance(data, dict):
        return []
    supported = data.get("supported")
    if not isinstance(supported, list):
        return []
    return [item for item in supported if isinstance(item, str) and item]


def pick_version(supported, modern):
    pool = MODERN_VERSIONS if modern else LEGACY_VERSIONS
    for version in reversed(pool):
        if version in supported:
            return version
    return None


def check_initialize_result(report, message, offered):
    result = message.get("result")
    if not isinstance(result, dict):
        add_finding(report, "error", "initialize_result", "initialize did not return a result object.", [SPEC_LIFECYCLE])
        return None
    version = result.get("protocolVersion")
    if not isinstance(version, str) or not version:
        add_finding(report, "error", "protocol_version_missing", "initialize result has no protocolVersion string.", [SPEC_LIFECYCLE])
        version = offered
    elif version not in KNOWN_VERSIONS:
        add_finding(
            report,
            "warning",
            "protocol_version_unrecognized",
            f"The server selected protocolVersion {version}, which is outside the versions this checker lists ({', '.join(KNOWN_VERSIONS)}). Session rules for the 2025-06-18 transport are still applied.",
            [SPEC_LIFECYCLE],
        )
    if not isinstance(result.get("capabilities"), dict):
        add_finding(report, "error", "capabilities_missing", "initialize result capabilities is not an object.", [SPEC_LIFECYCLE])
    server_info = result.get("serverInfo")
    if not isinstance(server_info, dict) or not isinstance(server_info.get("name"), str) or not server_info.get("name"):
        add_finding(report, "error", "server_info_missing", "initialize result serverInfo.name is missing.", [SPEC_LIFECYCLE])
    else:
        report["serverInfo"] = {
            "name": server_info.get("name"),
            "version": server_info.get("version") if isinstance(server_info.get("version"), str) else "",
        }
    report["offeredVersion"] = offered
    report["negotiatedVersion"] = version
    return version


def read_session(report, http):
    values = header_values(http["headers"], "mcp-session-id")
    if not values:
        report["session"] = {"present": False, "valid": False, "length": 0}
        return None
    if len(values) > 1:
        add_finding(report, "error", "session_header", "initialize returned more than one Mcp-Session-Id header.", [SPEC_TRANSPORT])
    problem = session_problem(values[0])
    report["session"] = {"present": True, "valid": problem is None, "length": len(values[0]) if isinstance(values[0], str) else 0}
    if problem:
        add_finding(report, "error", "session_header", problem, [SPEC_TRANSPORT])
        return None
    return values[0]


def walk_boolean_schemas(node, path, hits):
    if isinstance(node, bool):
        hits.append(path or "<schema>")
        return
    if isinstance(node, dict):
        for key, value in node.items():
            child = f"{path}.{key}" if path else key
            if key in {"properties", "patternProperties", "$defs", "definitions"} and isinstance(value, dict):
                for name, schema in value.items():
                    walk_boolean_schemas(schema, f"{child}.{name}", hits)
            elif key in {"items", "additionalProperties", "additionalItems", "contains", "not", "if", "then", "else", "propertyNames"}:
                walk_boolean_schemas(value, child, hits)
            elif key in {"allOf", "anyOf", "oneOf", "prefixItems"} and isinstance(value, list):
                for index, schema in enumerate(value):
                    walk_boolean_schemas(schema, f"{child}[{index}]", hits)
    elif isinstance(node, list):
        for index, schema in enumerate(node):
            walk_boolean_schemas(schema, f"{path}[{index}]", hits)


def check_tool(report, tool, index, seen_names):
    where = f"tools[{index}]"
    if not isinstance(tool, dict):
        add_finding(report, "error", "tool_shape", f"{where} is not an object.", [SPEC_TOOLS])
        return
    name = tool.get("name")
    if not isinstance(name, str) or not name:
        add_finding(report, "error", "tool_name", f"{where} has no name string.", [SPEC_TOOLS])
        name = where
    elif name in seen_names:
        add_finding(report, "error", "duplicate_tool_name", f"Tool name {name} is repeated.", [SPEC_TOOLS])
    else:
        seen_names.add(name)
    if "inputSchema" not in tool:
        add_finding(report, "error", "missing_input_schema", f"Tool {name} has no inputSchema.", [SPEC_TOOLS])
    else:
        schema = tool.get("inputSchema")
        if isinstance(schema, bool):
            add_finding(
                report,
                "error",
                "boolean_schema",
                f"Tool {name} uses a boolean inputSchema. A tool inputSchema is a JSON Schema object.",
                [SPEC_TOOLS],
                UNIT_BOOLEAN_SCHEMA,
            )
        elif not isinstance(schema, dict):
            add_finding(report, "error", "missing_input_schema", f"Tool {name} inputSchema is not a JSON object.", [SPEC_TOOLS])
        else:
            if schema.get("type") not in {None, "object"}:
                add_finding(
                    report,
                    "warning",
                    "input_schema_type",
                    f"Tool {name} inputSchema.type is {schema.get('type')!r}. The tools schema uses a JSON object schema.",
                    [SPEC_TOOLS],
                )
            hits = []
            walk_boolean_schemas(schema, "inputSchema", hits)
            nested = [item for item in hits if item != "inputSchema"]
            if nested:
                add_finding(
                    report,
                    "warning",
                    "boolean_schema",
                    f"Tool {name} contains boolean JSON Schema values at {', '.join(nested[:8])}.",
                    [SPEC_TOOLS],
                    UNIT_BOOLEAN_SCHEMA,
                )
    report["tools"].append({"name": name if isinstance(name, str) else where, "hasInputSchema": isinstance(tool.get("inputSchema"), dict)})


def send_initialized(report, url, session, protocol_version, timeout, max_bytes, legacy):
    payload = {"jsonrpc": "2.0", "method": "notifications/initialized"}
    headers = base_headers(session, protocol_version, include_protocol_header=True)
    http = post_rpc(report, url, payload, headers, timeout, max_bytes)
    if http is None:
        return
    if http["status"] == 202 and not http["body"].strip():
        return
    if http["status"] == 202:
        add_finding(report, "warning", "notification_body", "notifications/initialized returned HTTP 202 with a body. The transport says the body is empty.", [SPEC_TRANSPORT])
        return
    if http["status"] == 200 and not http["body"].strip():
        add_finding(report, "warning", "notification_status", "notifications/initialized returned HTTP 200 with an empty body. The 2025-06-18 transport says success is HTTP 202.", [SPEC_TRANSPORT])
        return
    if http["status"] >= 400:
        add_finding(
            report,
            "error",
            "notification_rejected",
            f"notifications/initialized returned HTTP {http['status']}. tools/list is still attempted.",
            [SPEC_TRANSPORT, SPEC_LIFECYCLE],
        )
        report["recoveries"].append({"code": "continue_after_notification", "detail": "tools/list was sent after the initialized notification was rejected."})
        return
    add_finding(report, "warning", "notification_status", f"notifications/initialized returned HTTP {http['status']}.", [SPEC_TRANSPORT])


def run_legacy(report, url, version, timeout, max_pages, max_bytes, allow_retry):
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": version,
            "capabilities": {},
            "clientInfo": {"name": CHECKER, "version": VERSION},
        },
    }
    headers = base_headers(None, None, include_protocol_header=False)
    http = post_rpc(report, url, payload, headers, timeout, max_bytes)
    if http is None:
        return "stop"
    if status_finding(report, http, "initialize"):
        message, notes = decode_rpc(http, 1)
        apply_notes(report, notes)
        if isinstance(message, dict) and message.get("error", {}).get("code") in {-32022, -32602}:
            supported = supported_versions(message)
            modern = pick_version(supported, True)
            if modern:
                return ("modern", modern)
        return "stop"
    if http["status"] == 405:
        add_finding(report, "error", "post_not_allowed", "POST initialize returned HTTP 405. Streamable HTTP requires POST.", [SPEC_TRANSPORT])
        probe_legacy_sse(report, url, timeout, max_bytes)
        return "stop"
    if http["status"] >= 400:
        message, notes = decode_rpc(http, 1)
        apply_notes(report, notes)
        supported = supported_versions(message) if isinstance(message, dict) else []
        code = message.get("error", {}).get("code") if isinstance(message, dict) and isinstance(message.get("error"), dict) else None
        modern = pick_version(supported, True)
        if code in {-32022, -32020} and modern:
            add_finding(
                report,
                "warning",
                "modern_protocol",
                f"initialize was rejected with JSON-RPC {code}. Supported versions include {modern}. A stateless tools/list for that revision is next.",
                [SPEC_MODERN_VERSIONING, SPEC_MODERN_TRANSPORT],
            )
            return ("modern", modern)
        legacy = pick_version(supported, False)
        if allow_retry and legacy and legacy != version and code in {-32602, -32022}:
            report["recoveries"].append({"code": "protocol_version_retry", "detail": f"Retried initialize with {legacy} from the server supported list."})
            return run_legacy(report, url, legacy, timeout, max_pages, max_bytes, False)
        if not any(item["code"] == "invalid_jsonrpc_error_code" for item in report["findings"]):
            detail = ""
            if isinstance(message, dict) and isinstance(message.get("error"), dict):
                detail = " " + str(message["error"].get("message") or "")
            add_finding(report, "error", "initialize_http", f"initialize returned HTTP {http['status']}.{detail}", [SPEC_LIFECYCLE], UNIT_PROTOCOL_HEADER if "protocol version" in detail.lower() else None)
        return "stop"
    if http["status"] != 200:
        add_finding(report, "error", "initialize_http", f"initialize returned HTTP {http['status']}. A request response is application/json or text/event-stream.", [SPEC_TRANSPORT])
    message, notes = decode_rpc(http, 1)
    apply_notes(report, notes)
    if not isinstance(message, dict) or "result" not in message:
        if isinstance(message, dict) and isinstance(message.get("error"), dict):
            supported = supported_versions(message)
            legacy = pick_version(supported, False)
            code = message["error"].get("code")
            if allow_retry and legacy and legacy != version and code in {-32602, -32022}:
                report["recoveries"].append({"code": "protocol_version_retry", "detail": f"Retried initialize with {legacy} from the server supported list."})
                return run_legacy(report, url, legacy, timeout, max_pages, max_bytes, False)
            modern = pick_version(supported, True)
            if code in {-32022, -32020} and modern:
                return ("modern", modern)
            add_finding(report, "error", "initialize_error", f"initialize returned an error: {message['error'].get('message')}", [SPEC_LIFECYCLE])
        return "stop"
    negotiated = check_initialize_result(report, message, version)
    if not negotiated:
        return "stop"
    session = None
    if negotiated not in MODERN_VERSIONS:
        session = read_session(report, http)
    else:
        report["session"] = {"present": False, "valid": False, "length": 0, "applicable": False}
    report["era"] = "legacy" if negotiated not in MODERN_VERSIONS else "modern"
    send_initialized(report, url, session, negotiated, timeout, max_bytes, True)
    paginate(report, url, session, negotiated, timeout, max_pages, max_bytes, modern=negotiated in MODERN_VERSIONS)
    return "done"


def probe_legacy_sse(report, url, timeout, max_bytes):
    headers = {"Accept": "text/event-stream", "User-Agent": USER_AGENT}
    http, error = http_request("GET", url, None, headers, min(timeout, 5), min(max_bytes, 8192))
    report["calls"].append({"rpcMethod": None, "httpMethod": "GET", "httpStatus": None if http is None else http["status"], "contentType": None})
    if error or http is None:
        add_finding(report, "warning", "legacy_sse_probe", f"The HTTP+SSE compatibility GET did not complete: {error}", [SPEC_TRANSPORT])
        return
    content = media_type(header_values(http["headers"], "content-type")[0] if header_values(http["headers"], "content-type") else "")
    if http["status"] == 200 and content == "text/event-stream":
        add_finding(
            report,
            "warning",
            "legacy_sse",
            "GET returned text/event-stream after POST was rejected. That matches the deprecated 2024-11-05 HTTP+SSE transport, which this check does not drive.",
            [SPEC_TRANSPORT],
        )
        report["recoveries"].append({"code": "legacy_sse_detected", "detail": "Recorded the deprecated SSE response and did not open its endpoint."})


def paginate(report, url, session, protocol_version, timeout, max_pages, max_bytes, modern):
    requested = []
    cursor = None
    seen_names = set()
    retried_session = False
    for page in range(1, max_pages + 1):
        if cursor is not None and cursor in requested:
            add_finding(report, "error", "duplicate_cursor", f"tools/list cursor {cursor!r} was already requested.", [SPEC_PAGINATION], UNIT_DUPLICATE_CURSOR)
            report["recoveries"].append({"code": "duplicate_cursor_stop", "detail": "Stopped before sending the repeated cursor again. Tools already read are kept."})
            return
        if cursor is not None:
            requested.append(cursor)
        http, message = tools_page(report, url, session, protocol_version, cursor, page, timeout, max_bytes, modern)
        if http is None:
            return
        if http["status"] == 404 and session and not modern and not retried_session:
            retried_session = True
            add_finding(
                report,
                "warning",
                "session_not_found",
                "tools/list returned HTTP 404 for a request that carried Mcp-Session-Id. One new initialize is attempted, then tools/list is repeated once.",
                [SPEC_TRANSPORT],
                UNIT_SESSION_NOT_FOUND,
            )
            report["recoveries"].append({"code": "session_reinitialize", "detail": "Dropped the session id, sent initialize again, and repeated tools/list once."})
            fresh = reinitialize(report, url, protocol_version, timeout, max_bytes)
            if fresh is None:
                return
            session = fresh
            http, message = tools_page(report, url, session, protocol_version, cursor, page, timeout, max_bytes, modern)
            if http is None:
                return
        if http["status"] == 400 and not session and not modern:
            body_text = http["body"].decode("utf-8", "replace").lower()
            if "session" in body_text:
                add_finding(
                    report,
                    "error",
                    "session_header_missing",
                    "tools/list returned HTTP 400 and the body mentions a session, but initialize did not return a usable Mcp-Session-Id.",
                    [SPEC_TRANSPORT],
                    UNIT_SESSION_REQUIRED,
                )
        if http["status"] >= 400 and not (http["status"] == 400 and message):
            if not any(item["code"] in {"accept_not_acceptable", "unsupported_media_type", "auth_required", "session_header_missing"} for item in report["findings"] if item["message"].startswith("tools/list") or http["status"] in {401, 403, 406, 415}):
                if http["status"] not in {401, 403, 406, 415}:
                    detail = ""
                    if isinstance(message, dict) and isinstance(message.get("error"), dict):
                        detail = " " + str(message["error"].get("message") or "")
                        if "protocol version" in detail.lower():
                            add_finding(report, "error", "protocol_version_header", f"tools/list returned HTTP {http['status']}.{detail}", [SPEC_TRANSPORT], UNIT_PROTOCOL_HEADER)
                        else:
                            add_finding(report, "error", "tools_list_http", f"tools/list returned HTTP {http['status']}.{detail}", [SPEC_TOOLS])
                    elif http["status"] != 404:
                        add_finding(report, "error", "tools_list_http", f"tools/list returned HTTP {http['status']}.", [SPEC_TOOLS])
        if not isinstance(message, dict) or "result" not in message:
            if isinstance(message, dict) and isinstance(message.get("error"), dict):
                add_finding(report, "error", "tools_list_error", f"tools/list returned an error: {message['error'].get('message')}", [SPEC_TOOLS])
            return
        result = message["result"]
        if not isinstance(result, dict):
            add_finding(report, "error", "tools_list_result", "tools/list result is not an object.", [SPEC_TOOLS])
            return
        tools = result.get("tools")
        if not isinstance(tools, list):
            add_finding(report, "error", "tools_not_list", "tools/list result tools is not an array.", [SPEC_TOOLS])
            return
        for tool in tools:
            check_tool(report, tool, len(report["tools"]), seen_names)
        report["pages"] = page
        if "nextCursor" not in result or result.get("nextCursor") is None:
            return
        nxt = result.get("nextCursor")
        if not isinstance(nxt, str) or nxt == "":
            add_finding(report, "error", "bad_cursor", "tools/list nextCursor is present but is not a non-empty string.", [SPEC_PAGINATION])
            return
        if nxt in requested:
            add_finding(
                report,
                "error",
                "duplicate_cursor",
                f"tools/list nextCursor {nxt!r} repeats a cursor already requested. Pagination stopped.",
                [SPEC_PAGINATION],
                UNIT_DUPLICATE_CURSOR,
            )
            report["recoveries"].append({"code": "duplicate_cursor_stop", "detail": "Kept tools read before the repeated cursor and did not request another page."})
            return
        cursor = nxt
    add_finding(
        report,
        "error",
        "pagination_cap",
        f"tools/list still returned nextCursor after {max_pages} pages. Pagination stopped.",
        [SPEC_PAGINATION],
        UNIT_PAGINATION_CAP,
    )
    report["recoveries"].append({"code": "pagination_cap_stop", "detail": "Kept the tools read inside the page cap."})


def tools_page(report, url, session, protocol_version, cursor, page, timeout, max_bytes, modern):
    params = {}
    if cursor is not None:
        params["cursor"] = cursor
    if modern:
        params["_meta"] = modern_meta(protocol_version)
    payload = {"jsonrpc": "2.0", "id": page + 1, "method": "tools/list", "params": params}
    headers = base_headers(None if modern else session, protocol_version, include_protocol_header=True)
    if modern:
        headers["Mcp-Method"] = "tools/list"
        headers["MCP-Protocol-Version"] = protocol_version
    http = post_rpc(report, url, payload, headers, timeout, max_bytes)
    if http is None:
        return None, None
    if status_finding(report, http, "tools/list"):
        message, notes = decode_rpc(http, page + 1)
        apply_notes(report, notes)
        return http, message
    message, notes = decode_rpc(http, page + 1)
    apply_notes(report, notes)
    return http, message


def reinitialize(report, url, protocol_version, timeout, max_bytes):
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": protocol_version,
            "capabilities": {},
            "clientInfo": {"name": CHECKER, "version": VERSION},
        },
    }
    http = post_rpc(report, url, payload, base_headers(None, None, False), timeout, max_bytes)
    if http is None or http["status"] != 200:
        add_finding(report, "error", "session_reinitialize_failed", "The follow-up initialize after HTTP 404 did not return HTTP 200.", [SPEC_TRANSPORT])
        return None
    message, notes = decode_rpc(http, 1)
    apply_notes(report, notes)
    if not isinstance(message, dict) or "result" not in message:
        add_finding(report, "error", "session_reinitialize_failed", "The follow-up initialize did not return a result.", [SPEC_LIFECYCLE])
        return None
    session = read_session(report, http)
    negotiated = message["result"].get("protocolVersion") if isinstance(message.get("result"), dict) else protocol_version
    if isinstance(negotiated, str) and negotiated:
        report["negotiatedVersion"] = negotiated
        protocol_version = negotiated
    send_initialized(report, url, session, protocol_version, timeout, max_bytes, True)
    return session


def run_modern(report, url, version, timeout, max_pages, max_bytes):
    report["era"] = "modern"
    report["offeredVersion"] = version
    report["negotiatedVersion"] = version
    report["session"] = {"present": False, "valid": False, "length": 0, "applicable": False}
    paginate(report, url, None, version, timeout, max_pages, max_bytes, modern=True)
    return "done"


def new_report(url):
    return {
        "ok": False,
        "checker": CHECKER,
        "version": VERSION,
        "contact": CONTACT,
        "url": url,
        "paid": False,
        "toolsCallSent": False,
        "era": None,
        "offeredVersion": None,
        "negotiatedVersion": None,
        "serverInfo": None,
        "session": {"present": False, "valid": False, "length": 0},
        "pages": 0,
        "tools": [],
        "calls": [],
        "recoveries": [],
        "findings": [],
        "unitsCatalog": {},
        "errorCount": 0,
        "warningCount": 0,
    }


def finalize(report, strict):
    report["errorCount"] = sum(1 for item in report["findings"] if item["severity"] == "error")
    report["warningCount"] = sum(1 for item in report["findings"] if item["severity"] == "warning")
    report["toolCount"] = len(report["tools"])
    report["strict"] = strict
    methods = [item.get("rpcMethod") for item in report["calls"] if item.get("rpcMethod")]
    report["toolsCallSent"] = "tools/call" in methods
    if report["toolsCallSent"]:
        add_finding(report, "error", "tools_call_sent", "The checker sent tools/call. That method is forbidden in this build.", [SPEC_TOOLS])
    report["errorCount"] = sum(1 for item in report["findings"] if item["severity"] == "error")
    report["warningCount"] = sum(1 for item in report["findings"] if item["severity"] == "warning")
    report["ok"] = report["errorCount"] == 0
    report.pop("unitsCatalog", None)


def check_endpoint(url, protocol_version=DEFAULT_PROTOCOL, timeout=30, max_pages=8, units=None, allow_http=False, max_bytes=MAX_BODY_DEFAULT, strict=False):
    guard_url(url, allow_http)
    if protocol_version not in KNOWN_VERSIONS:
        raise UsageError(f"protocol version must be one of: {', '.join(KNOWN_VERSIONS)}")
    if not 1 <= max_pages <= MAX_PAGES_CAP:
        raise UsageError(f"max pages must be from 1 to {MAX_PAGES_CAP}")
    report = new_report(url)
    report["unitsCatalog"] = units or {}
    if protocol_version in MODERN_VERSIONS:
        # A 4xx that is not a modern JSON-RPC error falls back to initialize.
        sentinel = len(report["findings"])
        run_modern(report, url, protocol_version, timeout, max_pages, max_bytes)
        modern_error = any(item["severity"] == "error" for item in report["findings"][sentinel:])
        recognized = any(item["code"] in {"accept_not_acceptable", "unsupported_media_type", "auth_required", "invalid_jsonrpc_error_code", "tools_list_error"} for item in report["findings"])
        transport = any(item["code"] == "transport" for item in report["findings"])
        if modern_error and not recognized and not transport and report["pages"] == 0:
            report["findings"] = [item for item in report["findings"] if item["code"] == "transport"]
            report["recoveries"].append({"code": "legacy_fallback", "detail": f"The {protocol_version} tools/list was not a recognized modern success. initialize is next, using {DEFAULT_PROTOCOL}."})
            run_legacy(report, url, DEFAULT_PROTOCOL, timeout, max_pages, max_bytes, True)
    else:
        outcome = run_legacy(report, url, protocol_version, timeout, max_pages, max_bytes, True)
        if isinstance(outcome, tuple) and outcome[0] == "modern":
            report["recoveries"].append({"code": "modern_tools_list", "detail": f"initialize was rejected. Sent stateless tools/list with protocol {outcome[1]}."})
            run_modern(report, url, outcome[1], timeout, max_pages, max_bytes)
    finalize(report, strict)
    return report


def format_human(report):
    lines = [
        f"{CHECKER} {VERSION}",
        f"url: {report['url']}",
        f"ok: {str(report['ok']).lower()}",
        f"era: {report.get('era')}",
        f"offered: {report.get('offeredVersion')}",
        f"negotiated: {report.get('negotiatedVersion')}",
        f"errors: {report['errorCount']}",
        f"warnings: {report['warningCount']}",
        f"pages: {report.get('pages')}",
        f"tools: {report.get('toolCount')}",
        f"paid: false",
        f"tools_call_sent: {str(report.get('toolsCallSent')).lower()}",
    ]
    if report.get("serverInfo"):
        lines.append(f"server: {report['serverInfo'].get('name')} {report['serverInfo'].get('version')}")
    for recovery in report.get("recoveries") or []:
        lines.append(f"recovery: {recovery.get('code')}: {recovery.get('detail')}")
    for finding in report["findings"]:
        lines.append("")
        lines.append(f"[{finding['severity']}] {finding['code']}")
        lines.append(finding["message"])
        if finding.get("spec"):
            lines.append("Spec: " + " ".join(finding["spec"]))
        lines.append(finding["remediation"])
        unit = finding.get("unit")
        if unit and unit.get("catalogMatch"):
            lines.append(f"Commons unit {unit['id']}: {unit.get('summary')}")
            if unit.get("action"):
                lines.append(f"Action: {unit['action']}")
    return "\n".join(lines) + "\n"


def format_annotation(finding):
    message = finding["message"] + " " + finding["remediation"]
    unit = finding.get("unit")
    if unit and unit.get("catalogMatch") and unit.get("summary"):
        message += " Commons unit " + unit["id"] + ": " + unit["summary"]

    def escape(value):
        return value.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")

    title = escape(finding["code"]).replace(":", "%3A").replace(",", "%2C")
    level = "warning" if finding["severity"] == "warning" else "error"
    return f"::{level} title={title}::{escape(message)}"


def write_github_output(report):
    path = os.environ.get("GITHUB_OUTPUT")
    if not path:
        return
    payload = json.dumps(report, sort_keys=True)
    if len(payload) > 20000:
        slim = dict(report)
        slim["toolsOmitted"] = True
        slim["tools"] = [{"name": item.get("name")} for item in report.get("tools") or []]
        payload = json.dumps(slim, sort_keys=True)
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(f"ok={'true' if report['ok'] else 'false'}\n")
        handle.write(f"error_count={report['errorCount']}\n")
        handle.write(f"warning_count={report['warningCount']}\n")
        handle.write("json<<MCP_WIRE_JSON\n")
        handle.write(payload)
        if not payload.endswith("\n"):
            handle.write("\n")
        handle.write("MCP_WIRE_JSON\n")


def load_commons_candidate():
    import importlib.util

    path = os.path.join(os.path.dirname(__file__), "commons_candidate.py")
    spec = importlib.util.spec_from_file_location("commons_candidate", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def env_enabled(name):
    return os.environ.get(name, "").strip().lower() in {"1", "true", "yes"}


def emit(report, as_json, annotations, github):
    if as_json:
        sys.stdout.write(json.dumps(report, indent=2, sort_keys=True) + "\n")
    else:
        sys.stdout.write(format_human(report))
        if report.get("commonsCandidates") is not None:
            sys.stdout.write("\ncommons_candidates publish false\n")
            sys.stdout.write(json.dumps(report["commonsCandidates"], indent=2, sort_keys=True) + "\n")
    if annotations or github:
        for finding in report["findings"]:
            line = format_annotation(finding) + "\n"
            sys.stderr.write(line)
            if github and not as_json:
                sys.stdout.write(line)


def parse_args(argv):
    parser = argparse.ArgumentParser(
        prog="mcp_wire_check.py",
        description=f"Unpaid read-only MCP Streamable HTTP check. Contact: {CONTACT}",
    )
    parser.add_argument("--url", default="")
    parser.add_argument("--protocol-version", default="")
    parser.add_argument("--timeout", type=float, default=None)
    parser.add_argument("--max-pages", type=int, default=None)
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--annotations", action="store_true")
    parser.add_argument("--strict", action="store_true")
    parser.add_argument("--units-url", default="")
    parser.add_argument("--units-file", default="")
    parser.add_argument("--no-units", action="store_true")
    parser.add_argument("--allow-http", action="store_true")
    parser.add_argument(
        "--report-to-commons",
        action="store_true",
        help="Emit a publish false Commons candidate for an unmatched error. No network write.",
    )
    parser.add_argument("--from-env", action="store_true")
    args = parser.parse_args(argv)
    if args.from_env:
        args.url = args.url or os.environ.get("INPUT_URL", "")
        args.protocol_version = args.protocol_version or os.environ.get("INPUT_PROTOCOL_VERSION", "")
        if args.timeout is None and os.environ.get("INPUT_TIMEOUT_SECONDS"):
            args.timeout = float(os.environ["INPUT_TIMEOUT_SECONDS"])
        if args.max_pages is None and os.environ.get("INPUT_MAX_PAGES"):
            args.max_pages = int(os.environ["INPUT_MAX_PAGES"])
        if os.environ.get("INPUT_STRICT", "").strip().lower() in {"1", "true", "yes"}:
            args.strict = True
        if env_enabled("INPUT_REPORT_TO_COMMONS"):
            args.report_to_commons = True
        args.units_url = args.units_url or os.environ.get("INPUT_UNITS_URL", "")
        args.annotations = True
    if not args.protocol_version:
        args.protocol_version = DEFAULT_PROTOCOL
    if args.timeout is None:
        args.timeout = 30
    if args.max_pages is None:
        args.max_pages = 8
    if not args.units_url:
        args.units_url = UNITS_URL
    return args


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    try:
        args = parse_args(argv)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2
    if not args.url:
        sys.stderr.write(f"Pass --url. Contact: {CONTACT}\n")
        return 2
    units = {}
    units_error = ""
    if args.units_file:
        try:
            units = load_units(path=args.units_file)
        except (UsageError, OSError, json.JSONDecodeError) as exc:
            sys.stderr.write(f"units file: {exc}\n")
            return 2
    elif not args.no_units:
        try:
            units = load_units(url=args.units_url, timeout=min(args.timeout, 20))
        except (UsageError, json.JSONDecodeError, OSError) as exc:
            units_error = str(exc)
    try:
        report = check_endpoint(
            args.url,
            protocol_version=args.protocol_version,
            timeout=args.timeout,
            max_pages=args.max_pages,
            units=units,
            allow_http=args.allow_http,
            strict=args.strict,
        )
    except UsageError as exc:
        sys.stderr.write(str(exc) + "\n")
        return 2
    if units_error:
        add_finding(report, "warning", "units_unavailable", f"The commons catalog was not loaded ({units_error}).", [UNITS_URL])
        report["warningCount"] = sum(1 for item in report["findings"] if item["severity"] == "warning")
        report["errorCount"] = sum(1 for item in report["findings"] if item["severity"] == "error")
        report["ok"] = report["errorCount"] == 0
    if args.report_to_commons:
        load_commons_candidate().attach_report(
            report,
            checker=CHECKER,
            surface="mcp",
            records=units,
            spec_urls=[SPEC_TRANSPORT, SPEC_LIFECYCLE, SPEC_TOOLS, SPEC_PAGINATION, SPEC_JSONRPC],
        )
    github = args.from_env or os.environ.get("GITHUB_ACTIONS") == "true"
    emit(report, args.json, args.annotations or github, github)
    if github:
        write_github_output(report)
    if report["errorCount"]:
        return 1
    if args.strict and report["warningCount"]:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
