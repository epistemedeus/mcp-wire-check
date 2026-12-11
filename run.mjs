#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Contact: contact@neomorphic.io
// Read-only public HTTPS probe. No npm dependencies.

import { lookup } from "node:dns/promises";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const MAX_REDIRECTS = 3;
const MAX_BYTES = 131072;
const COUNT_CAP = 262144;
const LLMS_BYTE_BUDGET = 100000;
const LLMS_OVERSIZE_PENALTY = 15;
const DISCOVERY_REPAIR_URL = "https://samedaydesk.com/care/buy?offer=agent_front_door";
const WORKFLOW_REPAIR_URL = "https://samedaydesk.com/checkout?offer=agent_workflow";
const MCP_SERVER_REPAIR_URL = "https://samedaydesk.com/checkout?offer=agent_mcp_server";
const PAYMENT_REPAIR_URL = "https://samedaydesk.com/care/buy?offer=machine_payment_route";
const STOREFRONT_REPAIR_URL = "https://samedaydesk.com/care/buy?offer=agent_storefront";
const WATCH_REPAIR_URL = "https://samedaydesk.com/care/buy?offer=keep_it_working";
export const COMMENT_MARKER = "<!-- mcp-wire-check -->";
export const LEADERBOARD_URL = "https://neomorphic.io/lab/leaderboard/?src=wire-check";
export const REPAIR_OFFERS = Object.freeze([
  Object.freeze({ id: "agent_workflow", name: "Hand one job to AI", usd: 149, price: "$149", url: WORKFLOW_REPAIR_URL }),
  Object.freeze({ id: "agent_front_door", name: "One line for your customers' AI", usd: 249, price: "$249", url: DISCOVERY_REPAIR_URL }),
  Object.freeze({ id: "agent_mcp_server", name: "Put your app inside ChatGPT and Claude", usd: 349, price: "$349", url: MCP_SERVER_REPAIR_URL }),
  Object.freeze({ id: "machine_payment_route", name: "Get paid by AI agents", usd: 499, price: "$499", url: PAYMENT_REPAIR_URL }),
  Object.freeze({ id: "agent_storefront", name: "A shop AI agents can buy from", usd: 999, price: "$999", url: STOREFRONT_REPAIR_URL }),
  Object.freeze({ id: "keep_it_working", name: "Keep it working", usd: 100, interval: "month", price: "$100/mo", url: WATCH_REPAIR_URL }),
]);
const PUBLISHED_USD = Object.freeze({
  agent_workflow: 149,
  agent_front_door: 249,
  agent_mcp_server: 349,
  machine_payment_route: 499,
  agent_storefront: 999,
  keep_it_working: 100,
});
if (REPAIR_OFFERS.length !== 6 || REPAIR_OFFERS.some((offer) => offer.usd !== PUBLISHED_USD[offer.id])) {
  throw new Error("published SameDayDesk offer prices drifted");
}
if (REPAIR_OFFERS.find((offer) => offer.id === "keep_it_working").price !== "$100/mo") {
  throw new Error("keep_it_working price drifted");
}
const OFFER_BY_ID = new Map(REPAIR_OFFERS.map((offer) => [offer.id, offer]));
const CHECK_OFFER = Object.freeze({
  ai_bots: "agent_workflow",
  ai_bot_ua_blocked: "agent_workflow",
  ai_bot_blocked: "agent_workflow",
  browser_blocked: "agent_workflow",
  llms_txt_oversized: "agent_workflow",
  a2a_agent_card: "agent_workflow",
  a2a_invalid_or_missing_card: "agent_workflow",
  llms_txt: "agent_front_door",
  llms_txt_missing: "agent_front_door",
  endpoint_dead: "agent_front_door",
  not_found: "agent_front_door",
  server_error: "agent_front_door",
  unreachable: "agent_front_door",
  origin: "agent_front_door",
  mcp_server_card: "agent_front_door",
  sep2127_missing_canonical_server_card: "agent_front_door",
  ai_catalog: "agent_front_door",
  sep2127_missing_ai_catalog: "agent_front_door",
  auth_gated: "agent_mcp_server",
  auth_required: "agent_mcp_server",
  bare_402: "machine_payment_route",
  payment_rail: "machine_payment_route",
  cors_missing_payment_required: "machine_payment_route",
  x402_header_overflow_8192: "machine_payment_route",
  x402_header_over_6500: "machine_payment_route",
  x402_missing_bazaar_extension: "agent_storefront",
});
const DEFAULT_TIMEOUT_MS = 8000;
const MCP_MAX_BODY_BYTES = 1024 * 1024;
const MCP_PROTOCOL_VERSION = "2025-03-26";
const MCP_ACCEPT = "application/json, text/event-stream";
const MCP_BADGE_SVG = "https://api.neomorphic.io/api/lab/v1/mcp-budget-badge.svg";
const MCP_AUDIT_URL = "https://api.neomorphic.io/api/lab/v1/mcp-budget";
const APIFY_MCP_BUDGET_URL = "https://apify.com/epistemedeus/mcp-tool-budget";
const WRITE_TOOL_NAME_RE = /(^|[_-])(create|update|delete|send|post|put|patch|remove|charge|pay)($|[_-])/i;
const MCP_PROTOCOL_RE = /^\d{4}-\d{2}-\d{2}$/;
const MCP_SESSION_RE = /^[A-Za-z0-9._~-]{1,200}$/;
const SENSITIVE_QUERY_KEY = /(?:^|[-_.])(api[-_.]?key|access[-_.]?token|auth|authorization|credential|password|secret|token)(?:$|[-_.])/i;
const POINTS = {
  origin: 15,
  ai_bots: 25,
  llms_txt: 15,
  mcp_server_card: 15,
  ai_catalog: 10,
  a2a_agent_card: 10,
  payment_rail: 10,
};

const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 WireCheck/1.0";
const BOTS = [
  { name: "GPTBot", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)" },
  { name: "ClaudeBot", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +https://www.anthropic.com)" },
  { name: "PerplexityBot", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)" },
];

export class ProbeError extends Error {
  constructor(code, reason) {
    super(`${code}: ${reason}`);
    this.name = "ProbeError";
    this.code = code;
    this.reason = reason;
  }
}

export function gradeFor(score) {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}

export function assessAddress(address) {
  const raw = String(address).trim().toLowerCase().replace(/^\[|\]$/g, "");
  const kind = isIP(raw);
  if (kind === 4) return assessV4(raw);
  if (kind === 6) return assessV6(raw);
  return { reason: "invalid", blocked: true };
}

function assessV4(ip) {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return { reason: "invalid", blocked: true };
  }
  const [a, b] = parts;
  if (a === 0) return { reason: "unspecified", blocked: true };
  if (a === 10) return { reason: "rfc1918", blocked: true };
  if (a === 100 && b >= 64 && b <= 127) return { reason: "cgnat", blocked: true };
  if (a === 127) return { reason: "loopback", blocked: true };
  if (a === 169 && b === 254) return { reason: "link_local", blocked: true };
  if (a === 172 && b >= 16 && b <= 31) return { reason: "rfc1918", blocked: true };
  if (a === 192 && b === 168) return { reason: "rfc1918", blocked: true };
  if (a === 192 && b === 0 && parts[2] === 0) return { reason: "special", blocked: true };
  if (a === 192 && b === 0 && parts[2] === 2) return { reason: "documentation", blocked: true };
  if (a === 198 && b === 51 && parts[2] === 100) return { reason: "documentation", blocked: true };
  if (a === 203 && b === 0 && parts[2] === 113) return { reason: "documentation", blocked: true };
  if (a === 198 && (b === 18 || b === 19)) return { reason: "benchmarking", blocked: true };
  if (a === 192 && b === 88 && parts[2] === 99) return { reason: "relay", blocked: true };
  if (a >= 224 && a <= 239) return { reason: "multicast", blocked: true };
  if (a >= 240) return { reason: "reserved", blocked: true };
  return { reason: "public", blocked: false };
}

function assessV6(ip) {
  const groups = expandV6(ip);
  if (!groups) return { reason: "invalid", blocked: true };
  const mapped = ipv4Mapped(groups);
  if (mapped) return assessV4(mapped);
  if (groups.every((group) => group === 0)) return { reason: "unspecified", blocked: true };
  if (groups[7] === 1 && groups.slice(0, 7).every((group) => group === 0)) return { reason: "loopback", blocked: true };
  if ((groups[0] & 0xfe00) === 0xfc00) return { reason: "ula", blocked: true };
  if ((groups[0] & 0xffc0) === 0xfe80) return { reason: "link_local", blocked: true };
  if ((groups[0] & 0xff00) === 0xff00) return { reason: "multicast", blocked: true };
  if ((groups[0] & 0xffc0) === 0xfec0) return { reason: "site_local", blocked: true };
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return { reason: "documentation", blocked: true };
  if (groups[0] === 0x2001 && groups[1] === 0) return { reason: "teredo", blocked: true };
  if (groups[0] === 0x2002) return { reason: "6to4", blocked: true };
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return { reason: "local_nat64", blocked: true };
  if (groups[0] === 0x100 && groups.slice(1).every((group) => group === 0)) return { reason: "discard", blocked: true };
  return { reason: "public", blocked: false };
}

function ipv4Mapped(groups) {
  if (groups[5] !== 0xffff || groups.slice(0, 5).some((group) => group !== 0)) return null;
  const hi = groups[6];
  const lo = groups[7];
  return [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join(".");
}

function expandV6(ip) {
  let text = ip.toLowerCase();
  if (text.includes(".")) {
    const last = text.lastIndexOf(":");
    const parts = text.slice(last + 1).split(".").map((part) => Number(part));
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    const hi = ((parts[0] << 8) | parts[1]).toString(16);
    const lo = ((parts[2] << 8) | parts[3]).toString(16);
    text = `${text.slice(0, last + 1)}${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (piece) => (piece ? piece.split(":").filter(Boolean) : []);
  const head = parse(halves[0]);
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    return head.map((group) => parseInt(group, 16));
  }
  const tail = parse(halves[1]);
  if (head.length + tail.length > 8) return null;
  const missing = 8 - head.length - tail.length;
  const groups = [...head, ...Array(missing).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(String(group)))) return null;
  return groups.map((group) => parseInt(group, 16));
}

function stripHost(hostname) {
  return String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function blockedName(hostname) {
  if (!hostname) return "hostname";
  if (hostname.includes(" ") || hostname.includes("\\") || hostname.includes("@")) return "hostname";
  if (hostname === "metadata" || hostname === "metadata.google.internal" || hostname.endsWith(".metadata.google.internal")) {
    return "metadata";
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal") || hostname.endsWith(".localdomain") || hostname.endsWith(".home.arpa") || hostname.endsWith(".lan")) {
    return "local_name";
  }
  if (!hostname.includes(".") && !isIP(hostname)) return "single_label";
  if (/^\d+$/.test(hostname)) return "decimal_ip";
  return "";
}

function isExactLoopback(hostname) {
  const host = stripHost(hostname);
  return host === "127.0.0.1" || host === "::1";
}

async function defaultResolve(hostname) {
  const rows = await lookup(hostname, { all: true, verbatim: true });
  return rows.map((row) => ({ address: row.address, family: row.family }));
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), ms);
  });
  return Promise.race([promise.finally(() => clearTimeout(timer)), timeout]);
}

export async function pinTarget(urlString, options = {}) {
  let url;
  try {
    url = new URL(String(urlString).trim());
  } catch {
    throw new ProbeError("invalid_url", "url");
  }
  if (url.username || url.password) throw new ProbeError("ssrf_blocked", "credentials");
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ProbeError("ssrf_blocked", "scheme");
  const hostname = stripHost(url.hostname);
  const loopbackHttp = options.allowLoopback === true && url.protocol === "http:" && isExactLoopback(hostname);
  if (url.protocol !== "https:" && !loopbackHttp) throw new ProbeError("ssrf_blocked", "scheme");
  const nameBlock = blockedName(hostname);
  if (nameBlock && !loopbackHttp) throw new ProbeError("ssrf_blocked", nameBlock);

  let address;
  if (isIP(hostname)) {
    const judgment = assessAddress(hostname);
    if (judgment.blocked && !(loopbackHttp && judgment.reason === "loopback")) {
      throw new ProbeError("ssrf_blocked", judgment.reason);
    }
    address = hostname;
  } else {
    let records;
    try {
      const resolve = options.resolve || defaultResolve;
      records = await withTimeout(Promise.resolve().then(() => resolve(hostname)), options.dnsTimeoutMs || 2000);
    } catch (error) {
      if (error instanceof ProbeError) throw error;
      throw new ProbeError(error.code === "ETIMEDOUT" ? "timeout" : "dns_unresolved", "dns");
    }
    if (!Array.isArray(records) || records.length === 0) throw new ProbeError("dns_unresolved", "dns");
    for (const record of records) {
      const judgment = assessAddress(record.address);
      if (judgment.blocked) throw new ProbeError("ssrf_blocked", judgment.reason);
    }
    address = String(records[0].address).replace(/^\[|\]$/g, "");
  }

  const copy = new URL(url.href);
  copy.hash = "";
  copy.username = "";
  copy.password = "";
  return {
    href: copy.href,
    protocol: copy.protocol,
    address,
    hostname,
    hostHeader: copy.host,
    port: Number(copy.port || (copy.protocol === "https:" ? 443 : 80)),
    pathname: copy.pathname || "/",
    search: copy.search || "",
    sni: hostname,
  };
}

function contentLengthHeader(headers) {
  const raw = headers && headers["content-length"];
  if (raw == null || raw === "") return null;
  const text = String(raw).split(",")[0].trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

function formatGrouped(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function flattenHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const name = String(key).toLowerCase();
    if (name === "set-cookie" || name === "cookie" || name === "authorization" || name === "proxy-authorization") continue;
    if (Array.isArray(value)) out[name] = value.map((item) => String(item)).join(", ");
    else if (value != null) out[name] = String(value);
  }
  return out;
}

function normalize(raw) {
  const headers = flattenHeaders(raw?.headers || {});
  const original = typeof raw?.body === "string" ? raw.body : "";
  const byteLength = Number.isSafeInteger(raw?.byteLength) && raw.byteLength >= 0
    ? raw.byteLength
    : Buffer.byteLength(original);
  const body = original.length > MAX_BYTES ? original.slice(0, MAX_BYTES) : original;
  const contentType = headers["content-type"] || "";
  let json = null;
  const trimmed = body.trim();
  if (contentType.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") json = parsed;
    } catch {
      json = null;
    }
  }
  const server = (headers.server || "").toLowerCase();
  const cloudflare = server.includes("cloudflare")
    || headers["cf-ray"] != null
    || headers["cf-mitigated"] != null
    || /cloudflare|attention required|sorry, you have been blocked/i.test(body);
  return {
    status: Number(raw?.status) || 0,
    headers,
    body,
    json,
    cloudflare,
    location: headers.location || "",
    byteLength,
  };
}

function emptyResponse() {
  return { status: 0, headers: {}, body: "", json: null, cloudflare: false, location: "", byteLength: 0 };
}

function nodeRequest(target, ua, timeoutMs) {
  const timeout = timeoutMs || DEFAULT_TIMEOUT_MS;
  const lib = target.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = lib.request({
      host: target.address,
      port: target.port,
      method: "GET",
      path: `${target.pathname}${target.search}`,
      servername: target.protocol === "https:" ? target.sni : undefined,
      headers: {
        Host: target.hostHeader,
        "User-Agent": ua,
        Accept: "application/json, text/plain, text/markdown, */*;q=0.1",
        "Accept-Encoding": "identity",
        Connection: "close",
      },
      rejectUnauthorized: true,
      timeout,
    }, (res) => {
      const chunks = [];
      let stored = 0;
      let received = 0;
      let closed = false;
      const declared = contentLengthHeader(flattenHeaders(res.headers));
      // Keep at most MAX_BYTES for content checks. Count past that, up to
      // COUNT_CAP, so a large llms.txt still reports its real size. When the
      // read stops at the cap, Content-Length is the size if it is at least
      // the number of bytes already seen. IncomingMessage.destroy() on this
      // TLS response exits the process, so stop with req.destroy() instead.
      const finishBody = (reason) => {
        if (closed) return;
        closed = true;
        const useDeclared = reason === "cap" && declared != null && declared >= received;
        finish(normalize({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
          byteLength: useDeclared ? declared : received,
        }));
      };
      res.on("data", (chunk) => {
        if (closed) return;
        received += chunk.length;
        if (stored < MAX_BYTES) {
          const room = MAX_BYTES - stored;
          const slice = chunk.subarray(0, Math.min(chunk.length, room));
          chunks.push(Buffer.from(slice));
          stored += slice.length;
        }
        if (received >= COUNT_CAP) {
          finishBody("cap");
          res.pause();
          req.destroy();
        }
      });
      res.on("end", () => finishBody("end"));
      res.on("error", () => finishBody("error"));
    });
    req.on("timeout", () => {
      req.destroy();
      finish(emptyResponse());
    });
    req.on("error", () => finish(emptyResponse()));
    req.end();
  });
}

const LLMS_REDIRECT_STATUSES = new Set([301, 302, 307, 308]);

function isLlmsRedirect(status) {
  return LLMS_REDIRECT_STATUSES.has(status);
}

async function requestTarget(target, ua, options) {
  try {
    const raw = options.requestImpl
      ? await options.requestImpl(target, { ua })
      : await nodeRequest(target, ua, options.timeoutMs);
    return normalize(raw);
  } catch (error) {
    if (error instanceof ProbeError) throw error;
    return emptyResponse();
  }
}

async function fetchOnce(startUrl, ua, options) {
  const target = await pinTarget(startUrl, options);
  return requestTarget(target, ua, options);
}

function resolveRedirect(current, location) {
  const text = String(location || "").trim();
  if (!text || text.length > 2048 || /[\u0000-\u0020\\]/.test(text)) return null;
  let next;
  try {
    next = new URL(text, current);
  } catch {
    return null;
  }
  next.hash = "";
  return next;
}

async function guardLlmsRedirect(nextUrl, approvedOrigin, options) {
  if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
    throw new ProbeError("ssrf_blocked", "scheme");
  }
  if (nextUrl.username || nextUrl.password) throw new ProbeError("ssrf_blocked", "credentials");
  const host = stripHost(nextUrl.hostname);
  const judgment = isIP(host) ? assessAddress(host) : null;
  const loopback = isExactLoopback(host) || judgment?.reason === "loopback";
  if (loopback && nextUrl.origin !== approvedOrigin) throw new ProbeError("ssrf_blocked", "loopback");
  await pinTarget(nextUrl.href, options);
}

async function fetchLlms(startUrl, ua, options) {
  let current = startUrl;
  const approvedOrigin = new URL(startUrl).origin;
  for (let followed = 0; ; followed += 1) {
    const target = await pinTarget(current, options);
    const response = await requestTarget(target, ua, options);
    const location = response.location;
    if (!isLlmsRedirect(response.status) || !location || followed >= MAX_REDIRECTS) {
      if (followed >= MAX_REDIRECTS && isLlmsRedirect(response.status) && location) {
        return { ...response, redirectLimited: true };
      }
      return response;
    }
    const nextUrl = resolveRedirect(current, location);
    if (!nextUrl) return response;
    await guardLlmsRedirect(nextUrl, approvedOrigin, options);
    current = nextUrl.href;
  }
}

function jsonObject(response) {
  return Boolean(response
    && response.status === 200
    && response.json
    && !Array.isArray(response.json)
    && Object.keys(response.json).length > 0);
}

function llmsText(response) {
  if (!response || response.status !== 200) return false;
  const body = response.body.trim();
  if (!body) return false;
  const head = body.slice(0, 240).toLowerCase();
  if (head.startsWith("<!doctype") || head.startsWith("<html") || head.includes("<head>")) return false;
  return true;
}

function llmsDetail(response) {
  if (llmsText(response)) return "HTTP 200 text";
  if (response?.redirectLimited) return "Redirect limit reached.";
  return `HTTP ${response?.status || 0}`;
}

function headerPresent(headers, name) {
  const value = headers?.[name];
  return typeof value === "string" && value.trim().length > 0;
}

function wwwPaymentChallenge(headers) {
  const www = headers?.["www-authenticate"] || "";
  return /\bpayment\b/i.test(www) || /x402/i.test(www);
}

function hasX402Accepts(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return false;
  if (!Array.isArray(json.accepts) || json.accepts.length === 0) return false;
  return json.accepts.every((item) => item && typeof item === "object" && !Array.isArray(item));
}

function isMppChallengeObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const method = typeof value.method === "string" && value.method.trim().length > 0;
  const intent = typeof value.intent === "string" && value.intent.trim().length > 0;
  const realm = typeof value.realm === "string" && value.realm.trim().length > 0;
  const request = Boolean(value.request && typeof value.request === "object" && !Array.isArray(value.request));
  return method || intent || realm || request;
}

function hasMppChallenge(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return false;
  if (isMppChallengeObject(json.challenge)) return true;
  if (isMppChallengeObject(json.mpp)) return true;
  return Boolean(json.mpp && typeof json.mpp === "object" && isMppChallengeObject(json.mpp.challenge));
}

function paymentRequirementsBody(response) {
  return hasX402Accepts(response?.json) || hasMppChallenge(response?.json);
}

function isBare402(response) {
  if (!response || response.status !== 402) return false;
  if (headerPresent(response.headers, "payment-required")) return false;
  if (wwwPaymentChallenge(response.headers)) return false;
  if (paymentRequirementsBody(response)) return false;
  return true;
}

function bare402Check(responses) {
  const bare = responses.some((response) => isBare402(response));
  if (!bare) {
    const challenged = responses.some((response) => response && response.status === 402);
    return {
      id: "bare_402",
      pass: true,
      skipped: false,
      points: 0,
      earned: 0,
      detail: challenged
        ? "HTTP 402 includes a payment challenge."
        : "No bare HTTP 402.",
    };
  }
  return {
    id: "bare_402",
    pass: false,
    skipped: false,
    points: 0,
    earned: 0,
    detail: "HTTP 402 without a PAYMENT-REQUIRED header, a WWW-Authenticate payment challenge, or a JSON payment requirements body. Do not sign. This is a credit or empty 402, not a price.",
  };
}

function llmsByteLength(response) {
  if (response && Number.isSafeInteger(response.byteLength) && response.byteLength >= 0) return response.byteLength;
  return Buffer.byteLength(response?.body || "");
}

function llmsOversizedCheck(response) {
  const byteLength = llmsByteLength(response);
  const oversized = Boolean(response && response.status === 200 && byteLength > LLMS_BYTE_BUDGET);
  if (!oversized) {
    const detail = response && response.status === 200
      ? `HTTP 200, ${formatGrouped(byteLength)} bytes within the 100,000 byte budget.`
      : "No oversized llms.txt. The 100,000 byte budget applies to HTTP 200.";
    return {
      id: "llms_txt_oversized",
      pass: true,
      skipped: false,
      points: 0,
      earned: 0,
      detail,
      ...(response && response.status === 200 ? { byteLength } : {}),
    };
  }
  const detail = [
    `context-bloat: ${formatGrouped(byteLength)} bytes > 100,000 byte budget.`,
    "Keep /llms.txt as a compact index under 100 KB and put verbose docs at /llms-full.txt.",
    "Keep an index in the first 80,000 characters.",
    `Repair: ${OFFER_BY_ID.get("agent_workflow").name} (${WORKFLOW_REPAIR_URL}).`,
  ].join(" ");
  return {
    id: "llms_txt_oversized",
    pass: false,
    skipped: false,
    points: LLMS_OVERSIZE_PENALTY,
    earned: -LLMS_OVERSIZE_PENALTY,
    detail,
    byteLength,
  };
}

function paymentSignal(page, x402) {
  if (page.status === 402) return "HTTP 402 payment challenge";
  if (page.headers["payment-required"]) return "PAYMENT-REQUIRED header";
  if (page.headers["x-payment"]) return "x-payment header";
  const www = page.headers["www-authenticate"] || "";
  if (/\bpayment\b/i.test(www) || /x402/i.test(www)) return "WWW-Authenticate payment challenge";
  if (jsonObject(x402)) return "/.well-known/x402 JSON";
  return "";
}

function check(id, pass, detail) {
  const points = POINTS[id];
  return { id, pass, skipped: false, points, earned: pass ? points : 0, detail };
}

function collapsed(id, detail) {
  return {
    classification: id,
    checks: [{ id, pass: false, skipped: false, points: 100, earned: 0, detail }],
  };
}

function scoreProbes(page, bots, files, checkBots, routeResponses = []) {
  const discovery = [files.llms, files.mcp, files.catalog, files.a2a, files.x402];
  const statuses = [page, ...discovery].map((item) => item.status);
  if (statuses.every((status) => status === 401)) {
    return collapsed("auth_gated", "HTTP 401 authentication required. The URL is gated, not missing.");
  }
  if (statuses.every((status) => status === 404)) {
    return collapsed("not_found", "HTTP 404. The URL did not resolve to a document.");
  }
  if (statuses.every((status) => status >= 500 && status <= 599)) {
    return collapsed("server_error", `HTTP ${page.status} server error.`);
  }
  if (statuses.every((status) => status === 0)) {
    return collapsed("unreachable", "The origin did not answer.");
  }

  const checks = [];
  const originOk = page.status === 402 || (page.status >= 200 && page.status < 300);
  if (originOk) checks.push(check("origin", true, `HTTP ${page.status}`));
  else if (page.status === 401) checks.push({ ...check("origin", false, "HTTP 401 authentication required."), id: "auth_gated" });
  else if (page.status === 403) checks.push({ ...check("origin", false, "HTTP 403 for a browser client."), id: "browser_blocked" });
  else if (page.status === 404) checks.push({ ...check("origin", false, "HTTP 404. The URL did not resolve to a document."), id: "not_found" });
  else if (page.status >= 500 && page.status <= 599) checks.push({ ...check("origin", false, `HTTP ${page.status} server error.`), id: "server_error" });
  else if (page.status === 0) checks.push({ ...check("origin", false, "The origin did not answer."), id: "unreachable" });
  else checks.push(check("origin", false, page.redirectLimited ? "Redirect limit reached." : `HTTP ${page.status}`));

  if (!checkBots) {
    checks.push({ id: "ai_bots", pass: true, skipped: true, points: POINTS.ai_bots, earned: POINTS.ai_bots, detail: "Bot probes skipped." });
  } else {
    const allowed = (bot) => bot.status === 402 || (bot.status >= 200 && bot.status < 300);
    const pass = bots.length === BOTS.length && bots.every(allowed);
    const denied = bots.filter((bot) => !allowed(bot));
    const cloudflare = denied.some((bot) => bot.cloudflare);
    const detail = pass
      ? "GPTBot, ClaudeBot, and PerplexityBot were allowed."
      : cloudflare
        ? `HTTP 403 from Cloudflare for ${denied.map((bot) => bot.name).join(", ")}.`
        : `Blocked user agents: ${denied.map((bot) => `${bot.name} HTTP ${bot.status}`).join(", ")}.`;
    checks.push({ ...check("ai_bots", pass, detail), cloudflare });
  }

  checks.push(check("llms_txt", llmsText(files.llms), llmsDetail(files.llms)));
  checks.push(llmsOversizedCheck(files.llms));
  checks.push(check("mcp_server_card", jsonObject(files.mcp), jsonObject(files.mcp) ? "HTTP 200 JSON" : `HTTP ${files.mcp.status}`));
  checks.push(check("ai_catalog", jsonObject(files.catalog), jsonObject(files.catalog) ? "HTTP 200 JSON" : `HTTP ${files.catalog.status}`));
  checks.push(check("a2a_agent_card", jsonObject(files.a2a), jsonObject(files.a2a) ? "HTTP 200 JSON" : `HTTP ${files.a2a.status}`));
  const paid = paymentSignal(page, files.x402);
  checks.push(check("payment_rail", Boolean(paid), paid || "No x402 or MPP payment signal"));
  checks.push(bare402Check([
    page,
    files.llms,
    files.mcp,
    files.catalog,
    files.a2a,
    files.x402,
    ...routeResponses,
  ]));

  let classification = "ok";
  if (checks.some((item) => item.id === "ai_bots" && !item.pass && item.cloudflare)) classification = "ai_bot_blocked";
  else if (checks.some((item) => !item.pass && !item.skipped)) classification = "gaps";
  return { classification, checks };
}

function publicReport(url, built) {
  const encoded = encodeURIComponent(url);
  const wireCheck = `https://neomorphic.io/lab/wire-check?url=${encoded}`;
  const diagnose = `https://samedaydesk.com/api/wire-repair/diagnose?url=${encoded}`;
  const score = Math.max(0, built.checks.reduce((sum, item) => sum + item.earned, 0));
  const failingChecks = built.checks.filter((item) => !item.pass && !item.skipped).map((item) => item.id);
  return {
    url,
    score,
    grade: gradeFor(score),
    classification: built.classification,
    failingChecks,
    checks: built.checks.map((item) => ({
      id: item.id,
      pass: item.pass,
      skipped: item.skipped,
      points: item.points,
      earned: item.earned,
      detail: item.detail,
      ...(item.cloudflare ? { cloudflare: true } : {}),
      ...(Number.isSafeInteger(item.byteLength) ? { byteLength: item.byteLength } : {}),
    })),
    badge: `[![Agent Wire Score](https://neomorphic.io/api/lab/v1/badge.svg?url=${encoded})](${wireCheck})`,
    links: { wireCheck, diagnose },
  };
}

const CHECK_LABELS = {
  origin: "Origin",
  auth_gated: "Authentication",
  browser_blocked: "Browser access",
  not_found: "URL",
  server_error: "Origin",
  unreachable: "Origin",
  ai_bots: "AI bots",
  llms_txt: "llms.txt",
  llms_txt_oversized: "llms.txt size",
  mcp_server_card: "MCP server card",
  ai_catalog: "AI catalog",
  a2a_agent_card: "A2A agent card",
  payment_rail: "x402 or MPP",
  bare_402: "Bare HTTP 402",
};

export function renderSummary(report) {
  const rows = report.checks.map((item) => {
    const result = item.skipped ? "skipped" : item.pass ? "pass" : "fail";
    const detail = String(item.detail).replace(/\|/g, "/").replace(/\s+/g, " ");
    return `| ${CHECK_LABELS[item.id] || item.id} | ${result} | ${item.earned}/${item.points} | ${detail} |`;
  });
  return [
    "## Wire Check",
    "",
    "| | |",
    "| --- | --- |",
    `| Score | ${report.score}/100 |`,
    `| Grade | ${report.grade} |`,
    `| URL | \`${report.url}\` |`,
    `| Failing checks | ${report.failingChecks.length ? report.failingChecks.join(", ") : "none"} |`,
    "",
    "| Check | Result | Points | Detail |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    "| Fix | Link |",
    "| --- | --- |",
    `| Wire Check lab | [Open the scored report](${report.links.wireCheck}) |`,
    `| Repair diagnosis | [Diagnose this URL](${report.links.diagnose}) |`,
    "",
    "Badge:",
    "",
    "```",
    report.badge,
    "```",
    "",
  ].join("\n");
}

async function audit(url, options) {
  const pinned = await pinTarget(url, options);
  const pageUrl = pinned.href;
  const origin = new URL(pageUrl).origin;
  const files = {
    llms: `${origin}/llms.txt`,
    mcp: `${origin}/.well-known/mcp/server-card.json`,
    catalog: `${origin}/.well-known/ai-catalog.json`,
    a2a: `${origin}/.well-known/agent-card.json`,
    x402: `${origin}/.well-known/x402`,
  };
  const pagePromise = fetchOnce(pageUrl, BROWSER_UA, options);
  const botPromise = options.checkBots
    ? Promise.all(BOTS.map(async (bot) => {
      const response = await fetchOnce(pageUrl, bot.ua, options);
      return {
        name: bot.name,
        status: response.status,
        cloudflare: response.status >= 400 && response.cloudflare,
        response,
      };
    }))
    : Promise.resolve([]);
  const filePromise = Promise.all(Object.entries(files).map(async ([key, href]) => {
    const response = key === "llms"
      ? await fetchLlms(href, BROWSER_UA, options)
      : await fetchOnce(href, BROWSER_UA, options);
    return [key, response];
  }));
  const [page, botReads, fileRows] = await Promise.all([pagePromise, botPromise, filePromise]);
  const loaded = Object.fromEntries(fileRows);
  const bots = botReads.map(({ response, ...bot }) => bot);
  return publicReport(pageUrl, scoreProbes(page, bots, loaded, options.checkBots, botReads.map((bot) => bot.response)));
}

function parseFailBelow(value) {
  if (value === undefined || value === null || String(value).trim() === "") return 0;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) throw new ProbeError("invalid_input", "fail-below");
  const number = Number(text);
  if (number > 100) throw new ProbeError("invalid_input", "fail-below");
  return number;
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  if (value === true || value === false) return value;
  const text = String(value).trim().toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  throw new ProbeError("invalid_input", "boolean");
}

function allowLoopbackFrom(options, env) {
  if (options.allowLoopback === true) return true;
  if (options.allowLoopback === false) return false;
  return env.WIRE_CHECK_ALLOW_LOOPBACK === "1"
    && typeof env.NODE_TEST_CONTEXT === "string"
    && env.NODE_TEST_CONTEXT.length > 0;
}

export function isWriteToolName(name) {
  WRITE_TOOL_NAME_RE.lastIndex = 0;
  return WRITE_TOOL_NAME_RE.test(String(name ?? ""));
}

export function budgetGrade(tokens) {
  const value = Number(tokens);
  const safe = Number.isFinite(value) ? Math.max(0, Math.ceil(value)) : 0;
  if (safe <= 1500) return "compact";
  if (safe <= 4000) return "lean";
  if (safe <= 10000) return "heavy";
  return "bloated";
}

export function summarizeTools(tools) {
  if (!Array.isArray(tools)) return null;
  const payload = JSON.stringify(tools);
  const payloadBytes = Buffer.byteLength(payload);
  const estimatedTokens = Math.ceil(payloadBytes / 4);
  let writeToolCount = 0;
  for (const tool of tools) {
    const name = tool && typeof tool.name === "string" ? tool.name : "";
    if (isWriteToolName(name)) writeToolCount += 1;
  }
  return {
    tool_count: tools.length,
    write_tool_count: writeToolCount,
    payload_bytes: payloadBytes,
    estimated_tokens: estimatedTokens,
    grade: budgetGrade(estimatedTokens),
  };
}

export function mcpBadgeUrl(summary) {
  return `${MCP_BADGE_SVG}?tools=${summary.tool_count}&write=${summary.write_tool_count}&tokens=${summary.estimated_tokens}`;
}

export function mcpAuditUrl(serverUrl) {
  return `${MCP_AUDIT_URL}?url=${encodeURIComponent(serverUrl)}`;
}

function cellText(value) {
  return String(value).replace(/\|/g, "%7C").replace(/`/g, "'").replace(/\s+/g, " ");
}

export function renderMcpComment(budget) {
  const audit = mcpAuditUrl(budget.url);
  const server = cellText(budget.url);
  if (!budget.ok) {
    return [
      "## MCP Budget",
      "",
      budget.detail || "The server did not return a tool list.",
      "",
      "| | |",
      "| --- | --- |",
      `| Server | \`${server}\` |`,
      "",
      `[Live audit](${audit})`,
      "",
      `[MCP tool budget actor](${APIFY_MCP_BUDGET_URL})`,
      "",
    ].join("\n");
  }
  const badge = `[![MCP Tool Budget](${budget.badge_url})](${audit})`;
  return [
    "## MCP Budget",
    "",
    badge,
    "",
    "| | |",
    "| --- | --- |",
    `| Server | \`${server}\` |`,
    `| Tools | ${budget.tool_count} |`,
    `| Write tools | ${budget.write_tool_count} |`,
    `| Estimated tokens | ${budget.estimated_tokens} |`,
    `| Grade | ${budget.grade} |`,
    "",
    "Write tools are a name match for create, update, delete, send, post, put, patch, remove, charge, or pay. A match is a hint, not proof of a write.",
    "",
    `[Live audit](${audit})`,
    "",
    `[MCP tool budget actor](${APIFY_MCP_BUDGET_URL})`,
    "",
  ].join("\n");
}

export function offerForCheck(id) {
  const offerId = CHECK_OFFER[id];
  return offerId ? OFFER_BY_ID.get(offerId) || null : null;
}

export function recommendRepair(ids) {
  let best = null;
  for (const id of ids || []) {
    const offer = offerForCheck(id);
    if (!offer || offer.id === "keep_it_working") continue;
    if (!best || offer.usd > best.usd) best = offer;
  }
  return best || OFFER_BY_ID.get("keep_it_working");
}

function repairCell(check) {
  if (!check || check.pass || check.skipped) return "";
  const offer = offerForCheck(check.id);
  if (!offer) return "";
  return `[${offer.name}](${offer.url}) (${offer.price})`;
}

export function renderPullRequestComment(report) {
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  const failing = Array.isArray(report?.failingChecks)
    ? report.failingChecks
    : checks.filter((item) => item && !item.pass && !item.skipped).map((item) => item.id);
  const next = recommendRepair(failing);
  const rows = checks.map((item) => {
    const label = CHECK_LABELS[item.id] || item.id;
    const result = item.skipped ? "skipped" : item.pass ? "pass" : "fail";
    return `| ${label} | ${result} | ${item.earned}/${item.points} | ${repairCell(item)} |`;
  });
  const wireCheck = report?.links?.wireCheck || "https://neomorphic.io/lab/wire-check";
  const diagnose = report?.links?.diagnose || "https://samedaydesk.com/api/wire-repair/diagnose";
  const lines = [
    COMMENT_MARKER,
    "",
    "## Wire Check",
    "",
    "| | |",
    "| --- | --- |",
    `| Score | ${report.score}/100 |`,
    `| Grade | ${report.grade} |`,
    `| URL | \`${cellText(report.url)}\` |`,
    `| Failing checks | ${failing.length ? failing.join(", ") : "none"} |`,
    `| Next | [${next.name}](${next.url}) (${next.price}) |`,
    "",
    "| Check | Result | Points | Repair |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    `[Wire Check lab](${wireCheck})`,
    "",
    `[Repair diagnosis](${diagnose})`,
    "",
    `[Leaderboard](${LEADERBOARD_URL})`,
    "",
    "This score is this run's HTTP read, and it is not a guarantee.",
    "",
  ];
  if (report?.mcpBudget) lines.push(renderMcpComment(report.mcpBudget).trimEnd(), "");
  return lines.join("\n");
}

function commentApiAllowed(apiUrl, allowLoopback) {
  let url;
  try {
    url = new URL(apiUrl);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  const hostname = stripHost(url.hostname);
  if (allowLoopback && url.protocol === "http:" && isExactLoopback(hostname)) return true;
  if (url.protocol !== "https:") return false;
  if (blockedName(hostname)) return false;
  if (isIP(hostname) && assessAddress(hostname).blocked) return false;
  return true;
}

function readPullNumber(eventPath) {
  if (!eventPath) return 0;
  try {
    const event = JSON.parse(readFileSync(eventPath, "utf8"));
    const number = event?.pull_request?.number ?? event?.number;
    if (typeof number === "number" && Number.isInteger(number) && number > 0) return number;
    if (typeof number === "string" && /^\d+$/.test(number) && Number(number) > 0) return Number(number);
  } catch {
    return 0;
  }
  return 0;
}

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const lower = name.toLowerCase();
  return headers[lower] || headers[name] || "";
}

function nextPage(link) {
  if (!link) return "";
  for (const part of String(link).split(",")) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) return match[1];
  }
  return "";
}

function sameApiOrigin(next, api) {
  try {
    return new URL(next).origin === new URL(api).origin;
  } catch {
    return false;
  }
}

async function githubJson(fetchImpl, url, token, method, payload) {
  const response = await fetchImpl(url, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "mcp-wire-check",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { status: response.status, link: headerValue(response.headers, "link"), data };
}

async function listIssueComments(fetchImpl, api, owner, repo, number, token) {
  const comments = [];
  let url = `${api}/repos/${owner}/${repo}/issues/${number}/comments?per_page=100`;
  for (let page = 0; page < 5 && url; page += 1) {
    const response = await githubJson(fetchImpl, url, token, "GET");
    if (response.status === 401 || response.status === 403) return { ok: false, denied: true, comments };
    if (response.status < 200 || response.status >= 300 || !Array.isArray(response.data)) {
      return { ok: false, denied: false, comments };
    }
    comments.push(...response.data);
    const next = nextPage(response.link);
    if (!next || next === url || !sameApiOrigin(next, api)) break;
    url = next;
  }
  return { ok: true, denied: false, comments };
}

async function createStickyComment(fetchImpl, api, owner, repo, number, token, body) {
  const created = await githubJson(
    fetchImpl,
    `${api}/repos/${owner}/${repo}/issues/${number}/comments`,
    token,
    "POST",
    { body },
  );
  if (created.status === 401 || created.status === 403) return { posted: false, reason: "pull_requests_write" };
  if (created.status < 200 || created.status >= 300) return { posted: false, reason: "request_failed" };
  const id = created.data && Number.isInteger(created.data.id) ? created.data.id : 0;
  return { posted: true, updated: false, id };
}

export async function syncStickyComment(options = {}) {
  const env = options.env || process.env;
  const enabled = parseBool(options.comment !== undefined ? options.comment : env.INPUT_COMMENT, false);
  if (!enabled) return { posted: false, reason: "comment_disabled" };
  const eventName = String(options.eventName !== undefined ? options.eventName : (env.GITHUB_EVENT_NAME || ""));
  if (eventName !== "pull_request") return { posted: false, reason: "not_pull_request" };
  const token = String(options.token !== undefined ? options.token : (env.GITHUB_TOKEN || "")).trim();
  if (!token) return { posted: false, reason: "missing_token" };
  const repository = String(options.repository !== undefined ? options.repository : (env.GITHUB_REPOSITORY || ""));
  const repoMatch = repository.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!repoMatch) return { posted: false, reason: "missing_repository" };
  const owner = repoMatch[1];
  const repo = repoMatch[2];
  const number = options.pullNumber || readPullNumber(options.eventPath !== undefined ? options.eventPath : env.GITHUB_EVENT_PATH);
  if (!number) return { posted: false, reason: "missing_pull_request" };
  const api = String(options.apiUrl !== undefined ? options.apiUrl : (env.GITHUB_API_URL || "https://api.github.com")).replace(/\/$/, "");
  if (!commentApiAllowed(api, options.allowLoopback === true)) return { posted: false, reason: "api_refused" };
  const body = String(options.body || "");
  if (!body.includes(COMMENT_MARKER)) return { posted: false, reason: "missing_marker" };
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  try {
    const listed = await listIssueComments(fetchImpl, api, owner, repo, number, token);
    if (listed.denied) return { posted: false, reason: "pull_requests_write" };
    if (!listed.ok) return { posted: false, reason: "request_failed" };
    const sticky = listed.comments
      .filter((row) => row && typeof row.body === "string" && row.body.includes(COMMENT_MARKER) && Number.isInteger(row.id) && row.id > 0)
      .sort((a, b) => a.id - b.id)[0];
    if (!sticky) return createStickyComment(fetchImpl, api, owner, repo, number, token, body);
    const updated = await githubJson(
      fetchImpl,
      `${api}/repos/${owner}/${repo}/issues/comments/${sticky.id}`,
      token,
      "PATCH",
      { body },
    );
    if (updated.status === 401 || updated.status === 403) return { posted: false, reason: "pull_requests_write" };
    if (updated.status === 404) return createStickyComment(fetchImpl, api, owner, repo, number, token, body);
    if (updated.status < 200 || updated.status >= 300) return { posted: false, reason: "request_failed" };
    return { posted: true, updated: true, id: sticky.id };
  } catch {
    return { posted: false, reason: "request_failed" };
  }
}

function failedBudget(url, detail) {
  const budget = { ok: false, url, detail };
  budget.pr_comment_markdown = renderMcpComment(budget);
  return budget;
}

function parseJsonObject(text) {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    return null;
  }
  return null;
}

export function parseSseMessages(text) {
  const messages = [];
  for (const block of String(text || "").split(/\r?\n\r?\n/)) {
    const data = [];
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (!data.length) continue;
    const payload = data.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    const parsed = parseJsonObject(payload);
    if (parsed) messages.push(parsed);
  }
  return messages;
}

export function parseMcpMessages(contentType, raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? "");
  const type = String(contentType || "").toLowerCase();
  if (type.includes("text/event-stream")) return parseSseMessages(text);
  if (type.includes("json")) {
    const parsed = parseJsonObject(text);
    return parsed ? [parsed] : [];
  }
  const parsed = parseJsonObject(text);
  if (parsed) return [parsed];
  return parseSseMessages(text);
}

export function rpcResult(messages, id) {
  const rows = Array.isArray(messages) ? messages : [];
  for (const message of rows) {
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    if (String(message.id) !== String(id)) continue;
    if (message.error) return { error: message.error };
    if (message.result && typeof message.result === "object" && !Array.isArray(message.result)) {
      return { result: message.result };
    }
  }
  for (const message of rows) {
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    if (message.result && typeof message.result === "object" && Array.isArray(message.result.tools)) {
      return { result: message.result };
    }
  }
  return null;
}

function cleanSession(value) {
  const text = String(value || "").trim();
  return MCP_SESSION_RE.test(text) ? text : "";
}

function rpcBody(method, id, params) {
  const payload = { jsonrpc: "2.0", method };
  if (id !== undefined) payload.id = id;
  if (params !== undefined) payload.params = params;
  return JSON.stringify(payload);
}

function nodeMcpPost(target, bodyText, headers, timeoutMs, maxBytes) {
  const timeout = timeoutMs || DEFAULT_TIMEOUT_MS;
  const cap = maxBytes || MCP_MAX_BODY_BYTES;
  const lib = target.protocol === "https:" ? https : http;
  const payload = Buffer.from(bodyText, "utf8");
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = lib.request({
      host: target.address,
      port: target.port,
      method: "POST",
      path: `${target.pathname}${target.search}`,
      servername: target.protocol === "https:" ? target.sni : undefined,
      headers: {
        "User-Agent": "mcp-wire-check/1.0",
        ...headers,
        Host: target.hostHeader,
        "Content-Length": String(payload.length),
        Connection: "close",
        "Accept-Encoding": "identity",
      },
      rejectUnauthorized: true,
      timeout,
    }, (res) => {
      const chunks = [];
      let received = 0;
      let closed = false;
      const declared = contentLengthHeader(flattenHeaders(res.headers));
      const finishBody = (reason) => {
        if (closed) return;
        closed = true;
        const truncated = reason === "cap";
        finish({
          status: res.statusCode || 0,
          headers: flattenHeaders(res.headers),
          body: truncated ? "" : Buffer.concat(chunks).toString("utf8"),
          byteLength: truncated && declared != null && declared >= received ? declared : received,
          truncated,
          timeout: false,
        });
      };
      if (declared != null && declared > cap) {
        finishBody("cap");
        res.pause();
        req.destroy();
        return;
      }
      res.on("data", (chunk) => {
        if (closed) return;
        received += chunk.length;
        if (received > cap) {
          finishBody("cap");
          res.pause();
          req.destroy();
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      res.on("end", () => finishBody("end"));
      res.on("error", () => finishBody("error"));
    });
    req.on("timeout", () => {
      req.destroy();
      finish({ status: 0, headers: {}, body: "", byteLength: 0, truncated: false, timeout: true });
    });
    req.on("error", () => {
      finish({ status: 0, headers: {}, body: "", byteLength: 0, truncated: false, timeout: false });
    });
    req.write(payload);
    req.end();
  });
}

async function mcpExchange(target, method, id, params, session, protocol, options) {
  const body = rpcBody(method, id, params);
  const headers = {
    Accept: MCP_ACCEPT,
    "Content-Type": "application/json",
    "mcp-protocol-version": protocol,
  };
  if (session) headers["mcp-session-id"] = session;
  return nodeMcpPost(target, body, headers, options.timeoutMs, options.maxBodyBytes);
}

function rpcFromResponse(response, id) {
  if (!response || response.timeout || response.truncated) return null;
  if (response.status < 200 || response.status >= 300) return null;
  const messages = parseMcpMessages(response.headers?.["content-type"], response.body);
  const parsed = rpcResult(messages, id);
  if (!parsed || parsed.error || !parsed.result) return null;
  return parsed.result;
}

async function readMcpBudget(target, options) {
  const initResponse = await mcpExchange(target, "initialize", 1, {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "mcp-wire-check", version: "1.0.0" },
  }, "", MCP_PROTOCOL_VERSION, options);
  const initResult = rpcFromResponse(initResponse, 1);
  if (!initResult) return failedBudget(target.href, "The server did not accept initialize.");
  const agreed = typeof initResult.protocolVersion === "string" && MCP_PROTOCOL_RE.test(initResult.protocolVersion)
    ? initResult.protocolVersion
    : MCP_PROTOCOL_VERSION;
  const session = cleanSession(initResponse.headers?.["mcp-session-id"]);
  await mcpExchange(target, "notifications/initialized", undefined, {}, session, agreed, options);
  const listed = await mcpExchange(target, "tools/list", 2, {}, session, agreed, options);
  const listResult = rpcFromResponse(listed, 2);
  if (!listResult || !Array.isArray(listResult.tools)) {
    return failedBudget(target.href, "The server did not return a tool list.");
  }
  const summary = summarizeTools(listResult.tools);
  if (!summary) return failedBudget(target.href, "The server did not return a tool list.");
  const budget = {
    ok: true,
    url: target.href,
    ...summary,
    badge_url: mcpBadgeUrl(summary),
  };
  budget.pr_comment_markdown = renderMcpComment(budget);
  return budget;
}

function rejectSensitiveMcpQuery(urlString) {
  let url;
  try {
    url = new URL(String(urlString).trim());
  } catch {
    return;
  }
  for (const key of url.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEY.test(key)) throw new ProbeError("ssrf_blocked", "credentials");
  }
}

export async function probeMcpBudget(url, options = {}) {
  rejectSensitiveMcpQuery(url);
  const target = await pinTarget(url, options);
  try {
    return await readMcpBudget(target, options);
  } catch (error) {
    if (error instanceof ProbeError) throw error;
    return failedBudget(target.href, "The server did not return a tool list.");
  }
}

export function parseMcpUrlArg(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let value;
  let found = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--mcp-url") {
      const next = args[index + 1];
      if (!next || next.startsWith("-")) throw new ProbeError("invalid_input", "mcp-url");
      value = next;
      found = true;
      index += 1;
    } else if (arg.startsWith("--mcp-url=")) {
      value = arg.slice("--mcp-url=".length);
      if (!value) throw new ProbeError("invalid_input", "mcp-url");
      found = true;
    }
  }
  return found ? value : undefined;
}

function renderRunSummary(report) {
  const wire = renderSummary(report);
  const extra = report.mcpBudget?.pr_comment_markdown;
  if (!extra) return wire;
  return wire + (extra.endsWith("\n") ? extra : `${extra}\n`);
}

function writeOutput(file, report) {
  if (!file) return;
  let delim = `WIREJSON_${randomBytes(8).toString("hex")}`;
  const json = JSON.stringify(report);
  if (json.includes(delim)) delim = `WIREJSON_${randomBytes(16).toString("hex")}`;
  const lines = [
    `score=${report.score}`,
    `grade=${report.grade}`,
    `failing-checks=${report.failingChecks.join(",")}`,
    `report-json<<${delim}`,
    json,
    delim,
  ];
  const budget = report.mcpBudget;
  if (budget) {
    if (budget.ok) {
      lines.push(
        `mcp_tool_count=${budget.tool_count}`,
        `mcp_write_tool_count=${budget.write_tool_count}`,
        `mcp_estimated_tokens=${budget.estimated_tokens}`,
        `mcp_grade=${budget.grade}`,
        `mcp_badge_url=${budget.badge_url}`,
      );
    }
    const comment = String(budget.pr_comment_markdown || "").replace(/\n$/, "");
    if (comment) {
      let marker = `MCPMD_${randomBytes(8).toString("hex")}`;
      if (comment.includes(marker)) marker = `MCPMD_${randomBytes(16).toString("hex")}`;
      lines.push(`pr_comment_markdown<<${marker}`, comment, marker);
    }
  }
  lines.push("");
  appendFileSync(file, lines.join("\n"));
}

export async function run(options = {}) {
  const env = options.env || process.env;
  try {
    const failBelow = parseFailBelow(options.failBelow !== undefined ? options.failBelow : env.INPUT_FAIL_BELOW);
    const checkBots = parseBool(options.checkBots !== undefined ? options.checkBots : env.INPUT_CHECK_BOTS, true);
    const stepSummary = parseBool(
      options.stepSummary !== undefined ? options.stepSummary : env.INPUT_GITHUB_STEP_SUMMARY,
      true,
    );
    const wantComment = parseBool(options.comment !== undefined ? options.comment : env.INPUT_COMMENT, false);
    const url = String(options.url !== undefined ? options.url : (env.INPUT_URL || "")).trim();
    if (!url) throw new ProbeError("invalid_input", "url");
    const mcpUrl = String(options.mcpUrl !== undefined ? options.mcpUrl : (env.INPUT_MCP_URL || "")).trim();
    const probeOptions = {
      allowLoopback: allowLoopbackFrom(options, env),
      resolve: options.resolve,
      requestImpl: options.requestImpl,
      timeoutMs: options.timeoutMs,
      dnsTimeoutMs: options.dnsTimeoutMs,
      maxBodyBytes: options.maxBodyBytes,
      checkBots,
    };
    if (mcpUrl) {
      rejectSensitiveMcpQuery(mcpUrl);
      await pinTarget(mcpUrl, probeOptions);
    }
    const report = await audit(url, probeOptions);
    if (mcpUrl) report.mcpBudget = await probeMcpBudget(mcpUrl, probeOptions);
    const outputPath = options.outputPath !== undefined ? options.outputPath : env.GITHUB_OUTPUT;
    const summaryPath = options.summaryPath !== undefined ? options.summaryPath : env.GITHUB_STEP_SUMMARY;
    writeOutput(outputPath, report);
    if (stepSummary) {
      const markdown = renderRunSummary(report);
      if (summaryPath) appendFileSync(summaryPath, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
      else console.log(markdown);
    }
    const code = report.score < failBelow ? 1 : 0;
    console.log(`Wire Score ${report.score}/100 grade ${report.grade}`);
    if (report.mcpBudget?.ok) {
      const budget = report.mcpBudget;
      console.log(`MCP Budget ${budget.tool_count} tools, ${budget.write_tool_count} write, ${budget.estimated_tokens} tokens, ${budget.grade}`);
    } else if (report.mcpBudget) {
      console.log("MCP Budget unavailable");
    }
    if (code === 1) console.log(`::error::Wire Score ${report.score} is below the fail-below threshold`);
    let comment = { posted: false, reason: "comment_disabled" };
    if (wantComment) {
      try {
        comment = await syncStickyComment({
          env,
          comment: true,
          allowLoopback: probeOptions.allowLoopback,
          body: renderPullRequestComment(report),
          fetchImpl: options.fetchImpl,
        });
      } catch {
        comment = { posted: false, reason: "request_failed" };
      }
      if (comment.posted) console.log(`Wire Check comment ${comment.updated ? "updated" : "created"}`);
      else console.log(`Wire Check comment skipped: ${comment.reason}`);
    }
    return { code, report, comment };
  } catch (error) {
    const code = error instanceof ProbeError ? error.code : "probe_failed";
    const reason = error instanceof ProbeError ? error.reason : "probe_failed";
    console.error(`${code}: ${reason}`);
    console.log(`::error::${code}: ${reason}`);
    return { code: 2, report: null, error: { code, reason } };
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (invokedDirectly()) {
  let mcpUrl;
  try {
    mcpUrl = parseMcpUrlArg(process.argv.slice(2));
  } catch (error) {
    const code = error instanceof ProbeError ? error.code : "probe_failed";
    const reason = error instanceof ProbeError ? error.reason : "probe_failed";
    console.error(`${code}: ${reason}`);
    console.log(`::error::${code}: ${reason}`);
    process.exit(2);
  }
  const result = await run(mcpUrl === undefined ? {} : { mcpUrl });
  process.exit(result.code);
}
