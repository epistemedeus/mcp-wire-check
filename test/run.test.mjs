import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assessAddress,
  budgetGrade,
  COMMENT_MARKER,
  LEADERBOARD_URL,
  REPAIR_OFFERS,
  gradeFor,
  isWriteToolName,
  mcpBadgeUrl,
  offerForCheck,
  parseMcpMessages,
  parseMcpUrlArg,
  recommendRepair,
  renderPullRequestComment,
  rpcResult,
  run,
  summarizeTools,
  syncStickyComment,
} from "../run.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const runPath = fileURLToPath(new URL("../run.mjs", import.meta.url));
const SECRET = "hunter2-wire";
const PAY_HEADER = "payheader-do-not-leak";
const CF_RAY = "ray-do-not-leak";

function json(body, extra = {}) {
  return {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
    body: JSON.stringify(body),
  };
}

function listen(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    seen.push({
      method: req.method,
      path: url.pathname,
      ua: req.headers["user-agent"] || "",
      cookie: req.headers.cookie,
      authorization: req.headers.authorization,
    });
    handler(req, res, url);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        seen,
        url: `http://127.0.0.1:${port}/`,
        drop: () => {
          if (typeof server.closeAllConnections === "function") server.closeAllConnections();
        },
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function aGrade(req, res, url) {
  if (url.pathname === "/llms.txt") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("# Example\n\nThis site publishes an llms.txt file.\n");
    return;
  }
  if (url.pathname === "/.well-known/mcp/server-card.json") {
    const payload = json({ name: "Example", version: "1.0.0", transport: "streamable-http" });
    res.writeHead(payload.status, payload.headers);
    res.end(payload.body);
    return;
  }
  if (url.pathname === "/.well-known/ai-catalog.json") {
    const payload = json({ specVersion: "0.9", entries: [] });
    res.writeHead(payload.status, payload.headers);
    res.end(payload.body);
    return;
  }
  if (url.pathname === "/.well-known/agent-card.json") {
    const payload = json({ name: "Example", protocolVersion: "0.3.0", url: "https://example.com" });
    res.writeHead(payload.status, payload.headers);
    res.end(payload.body);
    return;
  }
  if (url.pathname === "/.well-known/x402") {
    const payload = json({ resources: [] });
    res.writeHead(payload.status, payload.headers);
    res.end(payload.body);
    return;
  }
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "payment-required": PAY_HEADER,
    "set-cookie": `session=${SECRET}; HttpOnly`,
    "x-secret": SECRET,
  });
  res.end(`<!doctype html><title>ok</title>${SECRET}`);
}

function cloudflare(req, res) {
  const ua = req.headers["user-agent"] || "";
  if (/GPTBot|ClaudeBot|PerplexityBot/.test(ua)) {
    res.writeHead(403, {
      server: "cloudflare",
      "cf-ray": CF_RAY,
      "content-type": "text/html",
      "set-cookie": `session=${SECRET}`,
    });
    res.end(`<html>Attention Required ${SECRET}</html>`);
    return;
  }
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html", "set-cookie": `session=${SECRET}` });
    res.end("<html>home</html>");
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("missing");
}

function fixed(status, headers = {}) {
  return (_req, res) => {
    res.writeHead(status, { "content-type": "text/plain", ...headers });
    res.end(status === 401 ? "unauthorized" : "nope");
  };
}

function parseOutput(text) {
  const score = Number(text.match(/^score=(.*)$/m)[1]);
  const grade = text.match(/^grade=(.*)$/m)[1];
  const failing = text.match(/^failing-checks=(.*)$/m)[1];
  const marker = text.match(/^report-json<<(\S+)$/m)[1];
  const json = text.split(`report-json<<${marker}\n`)[1].split(`\n${marker}`)[0];
  return { score, grade, failing, report: JSON.parse(json) };
}

function spawnRun(env, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runPath, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function assertNoSecrets(text) {
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(PAY_HEADER), false);
  assert.equal(text.includes(CF_RAY), false);
  assert.equal(text.includes("\u2014"), false);
  assert.equal(text.toLowerCase().includes("set-cookie"), false);
  assert.equal(text.includes("Attention Required"), false);
}

test("grades use 90, 80, 70, and 60", () => {
  assert.equal(gradeFor(100), "A");
  assert.equal(gradeFor(90), "A");
  assert.equal(gradeFor(89), "B");
  assert.equal(gradeFor(80), "B");
  assert.equal(gradeFor(79), "C");
  assert.equal(gradeFor(70), "C");
  assert.equal(gradeFor(69), "D");
  assert.equal(gradeFor(60), "D");
  assert.equal(gradeFor(59), "F");
  assert.equal(gradeFor(0), "F");
});

test("an A-grade site scores 100 and the summary links stay free of secrets", async () => {
  const site = await listen(aGrade);
  const dir = await mkdtemp(path.join(tmpdir(), "wire-check-"));
  const summaryPath = path.join(dir, "summary.md");
  const outputPath = path.join(dir, "output.txt");
  try {
    const result = await run({
      url: site.url,
      allowLoopback: true,
      failBelow: 0,
      summaryPath,
      outputPath,
    });
    assert.equal(result.code, 0);
    assert.equal(result.report.score, 100);
    assert.equal(result.report.grade, "A");
    assert.deepEqual(result.report.failingChecks, []);
    const summary = await readFile(summaryPath, "utf8");
    const output = parseOutput(await readFile(outputPath, "utf8"));
    assert.equal(output.score, 100);
    assert.equal(output.grade, "A");
    assert.equal(output.failing, "");
    assert.equal(output.report.score, 100);
    for (const text of [summary, JSON.stringify(result.report), JSON.stringify(output.report)]) {
      assertNoSecrets(text);
      assert.match(text, /https:\/\/neomorphic\.io\/lab\/wire-check\?url=/);
      assert.match(text, /https:\/\/samedaydesk\.com\/api\/wire-repair\/diagnose\?url=/);
    }
    assert.match(summary, /\[Open the scored report\]\(https:\/\/neomorphic\.io\/lab\/wire-check\?url=/);
    assert.match(summary, /\[Diagnose this URL\]\(https:\/\/samedaydesk\.com\/api\/wire-repair\/diagnose\?url=/);
    const paths = new Set(site.seen.map((hit) => hit.path));
    for (const expected of ["/", "/llms.txt", "/.well-known/mcp/server-card.json", "/.well-known/ai-catalog.json", "/.well-known/agent-card.json", "/.well-known/x402"]) {
      assert.equal(paths.has(expected), true, expected);
    }
    assert.equal(site.seen.every((hit) => hit.method === "GET" && !hit.cookie && !hit.authorization), true);
    for (const name of ["GPTBot", "ClaudeBot", "PerplexityBot"]) {
      assert.equal(site.seen.some((hit) => hit.path === "/" && hit.ua.includes(name)), true, name);
      assert.equal(site.seen.some((hit) => hit.path !== "/" && hit.ua.includes(name)), false, name);
    }
  } finally {
    await site.close();
  }
});

test("Cloudflare AI bot 403 fails the bot check", async () => {
  const site = await listen(cloudflare);
  try {
    const result = await run({ url: site.url, allowLoopback: true, stepSummary: false });
    assert.equal(result.code, 0);
    assert.equal(result.report.score, 15);
    assert.equal(result.report.grade, "F");
    assert.equal(result.report.classification, "ai_bot_blocked");
    assert.equal(result.report.failingChecks.includes("ai_bots"), true);
    assert.equal(result.report.checks.find((item) => item.id === "ai_bots").cloudflare, true);
    assertNoSecrets(JSON.stringify(result.report));
    assert.match(result.report.checks.find((item) => item.id === "ai_bots").detail, /Cloudflare/);
  } finally {
    await site.close();
  }
});

test("HTTP 401 is an auth gate and HTTP 404 is a dead URL", async () => {
  const gated = await listen(fixed(401, { "www-authenticate": "Bearer realm=api" }));
  const missing = await listen(fixed(404));
  const broken = await listen(fixed(500));
  try {
    const auth = await run({ url: gated.url, allowLoopback: true, stepSummary: false });
    assert.equal(auth.report.classification, "auth_gated");
    assert.deepEqual(auth.report.failingChecks, ["auth_gated"]);
    assert.equal(auth.report.score, 0);
    assert.equal(auth.report.grade, "F");
    assert.equal(JSON.stringify(auth.report).includes("not_found"), false);

    const dead = await run({ url: missing.url, allowLoopback: true, stepSummary: false });
    assert.equal(dead.report.classification, "not_found");
    assert.deepEqual(dead.report.failingChecks, ["not_found"]);
    assert.equal(JSON.stringify(dead.report).includes("auth_gated"), false);

    const server = await run({ url: broken.url, allowLoopback: true, stepSummary: false });
    assert.equal(server.report.classification, "server_error");
    assert.deepEqual(server.report.failingChecks, ["server_error"]);
  } finally {
    await gated.close();
    await missing.close();
    await broken.close();
  }
});

test("private targets are refused before a connection", async () => {
  let hits = 0;
  const site = await listen((_req, res) => {
    hits += 1;
    res.writeHead(500);
    res.end("no");
  });
  const errors = [];
  const logs = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (line) => errors.push(String(line));
  console.log = (line) => logs.push(String(line));
  try {
    const refused = await run({ url: site.url, allowLoopback: false, stepSummary: false });
    assert.equal(refused.code, 2);
    assert.equal(hits, 0);
    const cases = [
      ["https://10.1.2.3/secret", "rfc1918"],
      ["https://192.168.0.5/", "rfc1918"],
      ["https://172.16.0.9/", "rfc1918"],
      ["https://169.254.169.254/latest/meta-data", "link_local"],
      ["https://127.0.0.1/", "loopback"],
      ["https://[::1]/", "loopback"],
      ["https://[fc00::1]/", "ula"],
      ["https://0.0.0.0/", "unspecified"],
      ["https://2130706433/", "loopback"],
      ["https://0177.0.0.1/", "loopback"],
      ["http://example.com/", "scheme"],
      ["https://localhost/admin", "local_name"],
      ["https://metadata.google.internal/", "metadata"],
      ["file:///etc/passwd", "scheme"],
      ["https://user:s3cret-token@example.com/path", "credentials"],
    ];
    for (const [url, reason] of cases) {
      const result = await run({ url, allowLoopback: true, stepSummary: false });
      assert.equal(result.code, 2, url);
      assert.equal(result.error.reason, reason, url);
    }
    const text = `${errors.join("\n")}\n${logs.join("\n")}`;
    assert.equal(text.includes("s3cret-token"), false);
    assert.equal(hits, 0);
  } finally {
    console.error = originalError;
    console.log = originalLog;
    await site.close();
  }
});

test("a private DNS answer and a link-local redirect are refused", async () => {
  let fetched = false;
  const dns = await run({
    url: "https://public.example/docs",
    stepSummary: false,
    resolve: async () => [{ address: "10.2.2.2", family: 4 }, { address: "8.8.8.8", family: 4 }],
    requestImpl: async () => {
      fetched = true;
      return { status: 200, headers: { "content-type": "text/plain" }, body: "no" };
    },
  });
  assert.equal(dns.code, 2);
  assert.equal(dns.error.reason, "rfc1918");
  assert.equal(fetched, false);

  const site = await listen((_req, res) => {
    res.writeHead(302, { location: "https://169.254.169.254/latest/meta-data" });
    res.end();
  });
  try {
    const redirect = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    assert.equal(redirect.code, 2);
    assert.equal(redirect.error.reason, "link_local");
    assert.equal(site.seen.length > 0, true);
  } finally {
    await site.close();
  }
});

test("fail-below exits 1 only when the score is lower", async () => {
  const perfect = await listen(aGrade);
  const blocked = await listen(cloudflare);
  const partial = await listen((req, res, url) => {
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html>home</html>");
      return;
    }
    if (url.pathname === "/.well-known/agent-card.json" || url.pathname === "/.well-known/x402") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("missing");
      return;
    }
    aGrade(req, res, url);
  });
  try {
    const open = await run({ url: blocked.url, allowLoopback: true, failBelow: 0, stepSummary: false });
    assert.equal(open.code, 0);
    assert.equal(open.report.score, 15);
    const fail = await run({ url: blocked.url, allowLoopback: true, failBelow: 16, stepSummary: false });
    assert.equal(fail.code, 1);
    const equal = await run({ url: blocked.url, allowLoopback: true, failBelow: 15, stepSummary: false });
    assert.equal(equal.code, 0);

    const gradeB = await run({ url: partial.url, allowLoopback: true, failBelow: 80, stepSummary: false });
    assert.equal(gradeB.report.score, 80);
    assert.equal(gradeB.report.grade, "B");
    assert.equal(gradeB.code, 0);
    const belowB = await run({ url: partial.url, allowLoopback: true, failBelow: 81, stepSummary: false });
    assert.equal(belowB.code, 1);

    const exact = await run({ url: perfect.url, allowLoopback: true, failBelow: 100, stepSummary: false });
    assert.equal(exact.code, 0);
    let badHits = 0;
    const bad = await listen((_req, res) => {
      badHits += 1;
      res.writeHead(500);
      res.end("no");
    });
    const invalid = await run({ url: bad.url, allowLoopback: true, failBelow: 101, stepSummary: false });
    assert.equal(invalid.code, 2);
    assert.equal(invalid.error.reason, "fail-below");
    assert.equal(badHits, 0);
    await bad.close();
  } finally {
    await perfect.close();
    await blocked.close();
    await partial.close();
  }
});

test("the CLI exit code follows fail-below and still refuses private addresses", async () => {
  const site = await listen(cloudflare);
  const dir = await mkdtemp(path.join(tmpdir(), "wire-check-cli-"));
  const outputPath = path.join(dir, "output.txt");
  const summaryPath = path.join(dir, "summary.md");
  try {
    const failed = await spawnRun({
      PATH: process.env.PATH || "",
      NODE_TEST_CONTEXT: "child",
      WIRE_CHECK_ALLOW_LOOPBACK: "1",
      INPUT_URL: site.url,
      INPUT_FAIL_BELOW: "90",
      INPUT_CHECK_BOTS: "true",
      INPUT_GITHUB_STEP_SUMMARY: "true",
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
    });
    assert.equal(failed.code, 1);
    const output = parseOutput(await readFile(outputPath, "utf8"));
    assert.equal(output.score, 15);
    assert.equal(output.grade, "F");
    assert.match(output.failing, /ai_bots/);
    const summary = await readFile(summaryPath, "utf8");
    assert.match(summary, /neomorphic\.io\/lab\/wire-check\?url=/);
    assert.match(summary, /samedaydesk\.com\/api\/wire-repair\/diagnose\?url=/);
    assertNoSecrets(`${summary}\n${JSON.stringify(output.report)}\n${failed.stdout}\n${failed.stderr}`);

    const hitsBefore = site.seen.length;
    const ungated = await spawnRun({
      PATH: process.env.PATH || "",
      WIRE_CHECK_ALLOW_LOOPBACK: "1",
      INPUT_URL: site.url,
      INPUT_FAIL_BELOW: "0",
    });
    assert.equal(ungated.code, 2);
    assert.match(ungated.stderr, /ssrf_blocked: scheme/);
    assert.equal(site.seen.length, hitsBefore);

    const privateNet = await spawnRun({
      PATH: process.env.PATH || "",
      NODE_TEST_CONTEXT: "child",
      WIRE_CHECK_ALLOW_LOOPBACK: "1",
      INPUT_URL: "https://10.9.8.7/latest",
      INPUT_FAIL_BELOW: "0",
    });
    assert.equal(privateNet.code, 2);
    assert.match(privateNet.stderr, /ssrf_blocked: rfc1918/);
    assert.equal(privateNet.stderr.includes("10.9.8.7"), false);
  } finally {
    await site.close();
  }
});

test("check-bots false skips bot requests and can still score 100", async () => {
  const site = await listen(aGrade);
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    assert.equal(result.code, 0);
    assert.equal(result.report.score, 100);
    assert.equal(result.report.checks.find((item) => item.id === "ai_bots").skipped, true);
    assert.equal(site.seen.some((hit) => /GPTBot|ClaudeBot|PerplexityBot/.test(hit.ua)), false);
  } finally {
    await site.close();
  }
});

test("a body larger than the read cap keeps the HTTP status already received", async () => {
  const site = await listen((req, res, url) => {
    if (url.pathname !== "/") {
      aGrade(req, res, url);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const chunk = Buffer.alloc(1024, 0x61);
    let sent = 0;
    const write = () => {
      while (sent < 160 * 1024) {
        if (!res.write(chunk)) {
          res.once("drain", write);
          return;
        }
        sent += chunk.length;
      }
      res.end();
    };
    write();
  });
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    assert.equal(result.code, 0);
    const origin = result.report.checks.find((item) => item.id === "origin");
    assert.equal(origin.pass, true);
    assert.match(origin.detail, /HTTP 200/);
  } finally {
    await site.close();
  }
});

function llmsSized(bytes, headers = {}) {
  const payload = Buffer.alloc(bytes, 0x61);
  return (req, res, url) => {
    if (url.pathname === "/llms.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", ...headers });
      res.end(payload);
      return;
    }
    aGrade(req, res, url);
  };
}

function sizeCheck(report) {
  return report.checks.find((item) => item.id === "llms_txt_oversized");
}

test("a compact llms.txt under 100 KB passes and keeps the badge", async () => {
  const site = await listen(llmsSized(10585));
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    const size = sizeCheck(result.report);
    assert.equal(result.code, 0);
    assert.equal(result.report.score, 100);
    assert.equal(result.report.grade, "A");
    assert.deepEqual(result.report.failingChecks, []);
    assert.equal(size.pass, true);
    assert.equal(size.earned, 0);
    assert.equal(size.byteLength, 10585);
    assert.match(size.detail, /10,585 bytes within the 100,000 byte budget/);
    assert.equal(result.report.checks.find((item) => item.id === "llms_txt").pass, true);
    assert.match(result.report.badge, /^\[!\[Agent Wire Score\]\(https:\/\/neomorphic\.io\/api\/lab\/v1\/badge\.svg\?url=/);
    assert.match(result.report.links.diagnose, /https:\/\/samedaydesk\.com\/api\/wire-repair\/diagnose\?url=/);
    assert.equal(JSON.stringify(result.report).includes("\u2014"), false);
  } finally {
    await site.close();
  }
});

test("an llms.txt of exactly 100,000 bytes passes", async () => {
  const site = await listen(llmsSized(100000, { "content-length": "100000" }));
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    const size = sizeCheck(result.report);
    assert.equal(result.report.score, 100);
    assert.equal(result.report.grade, "A");
    assert.equal(size.pass, true);
    assert.equal(size.byteLength, 100000);
    assert.equal(result.report.failingChecks.includes("llms_txt_oversized"), false);
    assert.equal(result.report.checks.find((item) => item.id === "llms_txt").earned, 15);
  } finally {
    await site.close();
  }
});

test("an llms.txt over 100,000 bytes is flagged and deducts 15 points", async () => {
  const site = await listen(llmsSized(135734, { "content-length": "135734" }));
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    const size = sizeCheck(result.report);
    const presence = result.report.checks.find((item) => item.id === "llms_txt");
    assert.equal(result.code, 0);
    assert.equal(result.report.score, 85);
    assert.equal(result.report.grade, "B");
    assert.deepEqual(result.report.failingChecks, ["llms_txt_oversized"]);
    assert.equal(presence.pass, true);
    assert.equal(presence.earned, 15);
    assert.equal(size.pass, false);
    assert.equal(size.earned, -15);
    assert.equal(size.byteLength, 135734);
    assert.match(size.detail, /context-bloat: 135,734 bytes > 100,000 byte budget/);
    assert.match(size.detail, /Keep \/llms\.txt as a compact index under 100 KB and put verbose docs at \/llms-full\.txt/);
    assert.match(size.detail, /first 80,000 characters/);
    assert.match(size.detail, /Hand one job to AI/);
    assert.match(size.detail, /https:\/\/samedaydesk\.com\/checkout\?offer=agent_workflow/);
    assert.equal(size.detail.includes("249"), false);
    assert.equal(size.detail.includes("USD"), false);
    assert.equal(size.detail.includes("\u2014"), false);
    assert.match(result.report.badge, /badge\.svg\?url=/);
  } finally {
    await site.close();
  }
});

test("a chunked llms.txt of 135,734 bytes is counted without Content-Length", async () => {
  const payload = Buffer.alloc(135734, 0x61);
  const site = await listen((req, res, url) => {
    if (url.pathname !== "/llms.txt") {
      aGrade(req, res, url);
      return;
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.write(payload.subarray(0, 60000));
    res.write(payload.subarray(60000));
    res.end();
  });
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    const size = sizeCheck(result.report);
    assert.equal(size.byteLength, 135734);
    assert.equal(size.pass, false);
    assert.equal(result.report.score, 85);
    assert.match(size.detail, /135,734 bytes > 100,000 byte budget/);
  } finally {
    await site.close();
  }
});

test("Content-Length above the read cap still reports the declared llms.txt size", async () => {
  const declared = 400000;
  const site = await listen((req, res, url) => {
    if (url.pathname !== "/llms.txt") {
      aGrade(req, res, url);
      return;
    }
    res.on("error", () => {});
    req.on("aborted", () => {});
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(declared),
    });
    const chunk = Buffer.alloc(16384, 0x62);
    let sent = 0;
    const write = () => {
      if (res.destroyed || res.writableEnded) return;
      while (sent < declared) {
        const size = Math.min(chunk.length, declared - sent);
        const ok = res.write(size === chunk.length ? chunk : chunk.subarray(0, size));
        sent += size;
        if (!ok) {
          res.once("drain", write);
          return;
        }
      }
      if (!res.destroyed) res.end();
    };
    write();
  });
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    const size = sizeCheck(result.report);
    assert.equal(size.byteLength, declared);
    assert.equal(size.pass, false);
    assert.equal(result.report.score, 85);
    assert.match(size.detail, /400,000 bytes > 100,000 byte budget/);
  } finally {
    await site.close();
  }
});

test("a missing llms.txt stays on the existing check", async () => {
  const site = await listen((req, res, url) => {
    if (url.pathname === "/llms.txt") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("missing");
      return;
    }
    aGrade(req, res, url);
  });
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    const size = sizeCheck(result.report);
    const presence = result.report.checks.find((item) => item.id === "llms_txt");
    assert.equal(result.report.score, 85);
    assert.equal(result.report.grade, "B");
    assert.equal(presence.pass, false);
    assert.equal(presence.earned, 0);
    assert.equal(size.pass, true);
    assert.equal(size.earned, 0);
    assert.equal(Object.hasOwn(size, "byteLength"), false);
    assert.deepEqual(result.report.failingChecks, ["llms_txt"]);
    assert.match(size.detail, /100,000 byte budget applies to HTTP 200/);
  } finally {
    await site.close();
  }
});

function compactLlms(body = "# Docs\n\nA compact index.\n") {
  return (req, res, url) => {
    if (url.pathname === "/llms.txt") {
      res.writeHead(301, { location: "/docs/llms.txt" });
      res.end();
      return;
    }
    if (url.pathname === "/docs/llms.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(body);
      return;
    }
    aGrade(req, res, url);
  };
}

test("a 301 to an oversized /docs/llms.txt is flagged llms_txt_oversized", async () => {
  const payload = Buffer.alloc(135734, 0x61);
  const site = await listen((req, res, url) => {
    if (url.pathname === "/llms.txt") {
      res.writeHead(301, { location: "/docs/llms.txt" });
      res.end();
      return;
    }
    if (url.pathname === "/docs/llms.txt") {
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(payload.length),
      });
      res.end(payload);
      return;
    }
    aGrade(req, res, url);
  });
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    const size = sizeCheck(result.report);
    const presence = result.report.checks.find((item) => item.id === "llms_txt");
    const paths = site.seen.map((hit) => hit.path);
    assert.equal(result.code, 0);
    assert.equal(result.report.score, 85);
    assert.equal(result.report.grade, "B");
    assert.equal(paths.includes("/llms.txt"), true);
    assert.equal(paths.includes("/docs/llms.txt"), true);
    assert.equal(presence.pass, true);
    assert.equal(presence.earned, 15);
    assert.equal(size.pass, false);
    assert.equal(size.earned, -15);
    assert.equal(size.byteLength, 135734);
    assert.equal(result.report.failingChecks.includes("llms_txt_oversized"), true);
    assert.match(size.detail, /135,734 bytes > 100,000 byte budget/);
  } finally {
    await site.close();
  }
});

test("a 301 to a compact /docs/llms.txt passes", async () => {
  const body = "# Docs\n\nA compact index.\n";
  const site = await listen(compactLlms(body));
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    const size = sizeCheck(result.report);
    assert.equal(result.code, 0);
    assert.equal(result.report.score, 100);
    assert.equal(result.report.grade, "A");
    assert.deepEqual(result.report.failingChecks, []);
    assert.equal(size.pass, true);
    assert.equal(size.byteLength, Buffer.byteLength(body));
    assert.equal(result.report.checks.find((item) => item.id === "llms_txt").pass, true);
    assert.equal(site.seen.some((hit) => hit.path === "/docs/llms.txt"), true);
  } finally {
    await site.close();
  }
});

test("302, 307, and 308 to a compact /docs/llms.txt pass", async () => {
  for (const status of [302, 307, 308]) {
    const site = await listen((req, res, url) => {
      if (url.pathname === "/llms.txt") {
        res.writeHead(status, { location: "/docs/llms.txt" });
        res.end();
        return;
      }
      if (url.pathname === "/docs/llms.txt") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("# Docs\n\nA compact index.\n");
        return;
      }
      aGrade(req, res, url);
    });
    try {
      const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
      assert.equal(result.report.score, 100, String(status));
      assert.equal(result.report.failingChecks.includes("llms_txt"), false, String(status));
      assert.equal(sizeCheck(result.report).pass, true, String(status));
      assert.equal(site.seen.some((hit) => hit.path === "/docs/llms.txt"), true, String(status));
    } finally {
      await site.close();
    }
  }
});

test("a 303 on /llms.txt is not followed", async () => {
  const site = await listen((req, res, url) => {
    if (url.pathname === "/llms.txt") {
      res.writeHead(303, { location: "/docs/llms.txt" });
      res.end();
      return;
    }
    if (url.pathname === "/docs/llms.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(Buffer.alloc(135734, 0x61));
      return;
    }
    aGrade(req, res, url);
  });
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    const presence = result.report.checks.find((item) => item.id === "llms_txt");
    assert.equal(result.code, 0);
    assert.equal(site.seen.some((hit) => hit.path === "/docs/llms.txt"), false);
    assert.equal(presence.pass, false);
    assert.match(presence.detail, /HTTP 303/);
    assert.equal(sizeCheck(result.report).pass, true);
    assert.equal(result.report.failingChecks.includes("llms_txt_oversized"), false);
  } finally {
    await site.close();
  }
});

test("page and discovery checks do not follow redirects", async () => {
  const sink = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("sink");
  });
  const sinkPort = new URL(sink.url).port;
  const site = await listen((req, res, url) => {
    if (url.pathname === "/") {
      res.writeHead(302, { location: "/landed" });
      res.end();
      return;
    }
    if (url.pathname === "/.well-known/mcp/server-card.json") {
      res.writeHead(301, { location: `http://127.0.0.1:${sinkPort}/stolen` });
      res.end();
      return;
    }
    if (url.pathname === "/landed") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>landed</html>");
      return;
    }
    aGrade(req, res, url);
  });
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    assert.equal(result.code, 0);
    assert.equal(sink.seen.length, 0);
    assert.equal(site.seen.some((hit) => hit.path === "/landed"), false);
    assert.equal(result.report.checks.find((item) => item.id === "origin").pass, false);
    assert.match(result.report.checks.find((item) => item.id === "origin").detail, /HTTP 302/);
    assert.equal(result.report.checks.find((item) => item.id === "mcp_server_card").pass, false);
    assert.match(result.report.checks.find((item) => item.id === "mcp_server_card").detail, /HTTP 301/);
    assert.equal(result.report.checks.find((item) => item.id === "llms_txt").pass, true);
  } finally {
    await site.close();
    await sink.close();
  }
});

test("an llms.txt redirect to loopback, a private IP, metadata, or a non-http scheme is refused before connect", async () => {
  const errors = [];
  const logs = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (line) => errors.push(String(line));
  console.log = (line) => logs.push(String(line));
  const sink = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("sink");
  });
  const sinkPort = new URL(sink.url).port;
  async function refuse(location, reason) {
    const before = sink.seen.length;
    const site = await listen((req, res, url) => {
      if (url.pathname === "/llms.txt") {
        res.writeHead(301, { location });
        res.end();
        return;
      }
      aGrade(req, res, url);
    });
    try {
      const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
      assert.equal(result.code, 2, location);
      assert.equal(result.error.reason, reason, location);
      assert.equal(sink.seen.length, before, location);
      assert.equal(site.seen.some((hit) => hit.path === "/docs/llms.txt"), false, location);
    } finally {
      await site.close();
    }
  }
  try {
    await refuse(`http://127.0.0.1:${sinkPort}/stolen`, "loopback");
    await refuse("https://10.1.2.3/secret", "rfc1918");
    await refuse("https://192.168.1.9/secret", "rfc1918");
    await refuse("https://metadata.google.internal/computeMetadata/v1/", "metadata");
    await refuse("file:///etc/passwd", "scheme");
    await refuse("gopher://127.0.0.1/secret", "scheme");
    const text = `${errors.join("\n")}\n${logs.join("\n")}`;
    assert.equal(text.includes("etc/passwd"), false);
    assert.equal(text.includes("/stolen"), false);
    assert.equal(sink.seen.length, 0);
  } finally {
    console.error = originalError;
    console.log = originalLog;
    await sink.close();
  }
});

test("more than 3 llms.txt redirects stop without another request", async () => {
  const site = await listen((req, res, url) => {
    const hop = url.pathname === "/llms.txt" ? 0 : Number(/^\/hop\/(\d+)$/.exec(url.pathname)?.[1]);
    if (url.pathname === "/llms.txt" || /^\/hop\/\d+$/.test(url.pathname)) {
      if (hop < 4) {
        res.writeHead(301, { location: `/hop/${hop + 1}` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("# Should not be fetched\n");
      return;
    }
    aGrade(req, res, url);
  });
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    const paths = site.seen.map((hit) => hit.path);
    const presence = result.report.checks.find((item) => item.id === "llms_txt");
    assert.equal(result.code, 0);
    assert.equal(paths.includes("/llms.txt"), true);
    assert.equal(paths.includes("/hop/1"), true);
    assert.equal(paths.includes("/hop/2"), true);
    assert.equal(paths.includes("/hop/3"), true);
    assert.equal(paths.includes("/hop/4"), false);
    assert.equal(presence.pass, false);
    assert.match(presence.detail, /Redirect limit reached/);
    assert.equal(sizeCheck(result.report).pass, true);
    assert.equal(result.report.failingChecks.includes("llms_txt_oversized"), false);
  } finally {
    await site.close();
  }
});

test("exactly 3 llms.txt redirects still measure the final body", async () => {
  const body = "# Docs\n\nThree hops, still compact.\n";
  const site = await listen((req, res, url) => {
    const hop = url.pathname === "/llms.txt" ? 0 : Number(/^\/hop\/(\d+)$/.exec(url.pathname)?.[1]);
    if (url.pathname === "/llms.txt" || /^\/hop\/\d+$/.test(url.pathname)) {
      if (hop < 3) {
        res.writeHead(308, { location: `/hop/${hop + 1}` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(body);
      return;
    }
    aGrade(req, res, url);
  });
  try {
    const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
    const paths = site.seen.map((hit) => hit.path);
    assert.equal(result.report.score, 100);
    assert.equal(paths.includes("/hop/3"), true);
    assert.equal(paths.includes("/hop/4"), false);
    assert.equal(sizeCheck(result.report).pass, true);
    assert.equal(sizeCheck(result.report).byteLength, Buffer.byteLength(body));
    assert.equal(result.report.checks.find((item) => item.id === "llms_txt").pass, true);
  } finally {
    await site.close();
  }
});

function page402(headers, body, contentType = "text/plain; charset=utf-8") {
  return (req, res, url) => {
    if (url.pathname === "/") {
      res.writeHead(402, { "content-type": contentType, ...headers });
      res.end(body);
      return;
    }
    aGrade(req, res, url);
  };
}

test("a bare HTTP 402 without PAYMENT-REQUIRED is flagged bare_402", async () => {
  const cases = [
    page402({}, "payment required"),
    page402({}, JSON.stringify({ error: "insufficient credits" }), "application/json"),
    page402({}, JSON.stringify({ accepts: [] }), "application/json"),
    page402({}, JSON.stringify({ accepts: ["exact"] }), "application/json"),
    page402({ "www-authenticate": "Bearer realm=api" }, ""),
  ];
  for (const handler of cases) {
    const site = await listen(handler);
    try {
      const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
      const bare = result.report.checks.find((item) => item.id === "bare_402");
      assert.equal(result.code, 0);
      assert.equal(result.report.score, 100);
      assert.equal(bare.pass, false);
      assert.equal(bare.points, 0);
      assert.equal(bare.earned, 0);
      assert.equal(result.report.failingChecks.includes("bare_402"), true);
      assert.equal(result.report.classification, "gaps");
      assert.match(bare.detail, /Do not sign/);
      assert.equal(bare.detail.includes("\u2014"), false);
      assert.equal(result.report.checks.find((item) => item.id === "origin").pass, true);
      assert.equal(result.report.checks.find((item) => item.id === "payment_rail").pass, true);
      const weights = {
        origin: 15,
        ai_bots: 25,
        llms_txt: 15,
        mcp_server_card: 15,
        ai_catalog: 10,
        a2a_agent_card: 10,
        payment_rail: 10,
      };
      for (const [id, points] of Object.entries(weights)) {
        assert.equal(result.report.checks.find((item) => item.id === id).points, points, id);
      }
    } finally {
      await site.close();
    }
  }
});

test("HTTP 402 with a payment challenge is not bare_402", async () => {
  const sentinel = "pay-402-do-not-leak";
  const accepts = {
    x402Version: 2,
    accepts: [{ scheme: "exact", network: "eip155:8453", amount: "50000" }],
  };
  const mpp = {
    challenge: {
      id: "ch_1",
      realm: "agents.example",
      method: "evm",
      intent: "charge",
      request: { amount: "50000" },
    },
  };
  const cases = [
    page402({ "payment-required": sentinel }, ""),
    page402({ "www-authenticate": 'Payment realm="agents.example", method="evm", intent="charge"' }, ""),
    page402({}, JSON.stringify(accepts), "application/json"),
    page402({}, JSON.stringify(mpp), "application/json"),
  ];
  for (const handler of cases) {
    const site = await listen(handler);
    try {
      const result = await run({ url: site.url, allowLoopback: true, checkBots: false, stepSummary: false });
      const bare = result.report.checks.find((item) => item.id === "bare_402");
      assert.equal(result.code, 0);
      assert.equal(result.report.score, 100);
      assert.equal(result.report.grade, "A");
      assert.equal(bare.pass, true);
      assert.equal(bare.earned, 0);
      assert.equal(result.report.failingChecks.includes("bare_402"), false);
      assert.deepEqual(result.report.failingChecks, []);
      assert.match(bare.detail, /payment challenge/);
      const text = JSON.stringify(result.report);
      assert.equal(text.includes(sentinel), false);
      assert.equal(text.includes("\u2014"), false);
    } finally {
      await site.close();
    }
  }
});

function readReqBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function toolsAtTokens(tokens) {
  const shell = [{ name: "read", description: "" }];
  const overhead = Buffer.byteLength(JSON.stringify(shell));
  const targetBytes = tokens * 4;
  const pad = targetBytes - overhead;
  assert.equal(pad >= 0, true, String(tokens));
  const tools = [{ name: "read", description: "a".repeat(pad) }];
  const summary = summarizeTools(tools);
  assert.equal(summary.payload_bytes, targetBytes);
  assert.equal(summary.estimated_tokens, tokens);
  assert.equal(summary.estimated_tokens, Math.ceil(summary.payload_bytes / 4));
  return summary;
}

const JSON_TOOLS = [
  { name: "read" },
  { name: "create_issue" },
  { name: "list_posts" },
  { name: "send-mail" },
  { name: "update" },
  { name: "search" },
  { name: "delete_row" },
  { name: "POST" },
  { name: "patch_doc" },
  { name: "remove" },
  { name: "charge" },
  { name: "pay" },
  { name: "put" },
  { name: "posts" },
  { name: "payment" },
  { name: "createIssue" },
];

function parseMcpOutput(text) {
  const pick = (name) => {
    const match = text.match(new RegExp(`^${name}=(.*)$`, "m"));
    return match ? match[1] : "";
  };
  const marker = text.match(/^pr_comment_markdown<<(\S+)$/m);
  let comment = "";
  if (marker) {
    const token = marker[1];
    comment = text.split(`pr_comment_markdown<<${token}\n`)[1].split(`\n${token}`)[0];
  }
  return {
    toolCount: pick("mcp_tool_count"),
    writeCount: pick("mcp_write_tool_count"),
    tokens: pick("mcp_estimated_tokens"),
    grade: pick("mcp_grade"),
    badge: pick("mcp_badge_url"),
    comment,
  };
}

function mcpCalls(seen) {
  return seen.filter((hit) => hit.method === "POST");
}

async function serveMcp(mode, tools) {
  const calls = [];
  const site = await listen(async (req, res, url) => {
    try {
      if (req.method === "POST" && url.pathname === "/mcp") {
        const raw = await readReqBody(req);
        let message = null;
        try {
          message = JSON.parse(raw);
        } catch {
          message = null;
        }
        calls.push({
          session: req.headers["mcp-session-id"] || "",
          accept: req.headers.accept || "",
          contentType: req.headers["content-type"] || "",
          authorization: req.headers.authorization || "",
          cookie: req.headers.cookie || "",
          protocol: req.headers["mcp-protocol-version"] || "",
          rpcMethod: message && message.method ? message.method : "",
          rpcId: message ? message.id : undefined,
        });
        const session = "sess-budget-1";
        if (message && message.method === "initialize") {
          const payload = {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
            },
          };
          const headers = { "mcp-session-id": session };
          if (mode === "sse") {
            res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
            res.end(`: ready\nevent: message\ndata: ${JSON.stringify(payload)}\n\n`);
          } else {
            res.writeHead(200, { ...headers, "content-type": "application/json" });
            res.end(JSON.stringify(payload));
          }
          return;
        }
        if (message && message.method === "notifications/initialized") {
          res.writeHead(mode === "sse" ? 500 : 202, { "content-type": "application/json" });
          res.end(mode === "sse" ? "nope" : "");
          return;
        }
        if (message && message.method === "tools/list") {
          const payload = { jsonrpc: "2.0", id: message.id, result: { tools } };
          if (mode === "sse") {
            res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": session });
            res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          } else {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(payload));
          }
          return;
        }
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32601, message: "nope" } }));
        return;
      }
      aGrade(req, res, url);
    } catch {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end("error");
    }
  });
  return { site, calls, mcpUrl: new URL("/mcp", site.url).href };
}

test("MCP budget grades, write names, and the badge query", () => {
  for (const name of ["create", "update_user", "delete-row", "send", "POST", "put_file", "patch", "remove_item", "charge_card", "pay", "my_create_tool", "Create"]) {
    assert.equal(isWriteToolName(name), true, name);
  }
  for (const name of ["list", "read_file", "posts", "payment", "createIssue", "recreate", "search", "list_posts", ""]) {
    assert.equal(isWriteToolName(name), false, name);
  }
  assert.equal(budgetGrade(0), "compact");
  assert.equal(budgetGrade(1500), "compact");
  assert.equal(budgetGrade(1501), "lean");
  assert.equal(budgetGrade(4000), "lean");
  assert.equal(budgetGrade(4001), "heavy");
  assert.equal(budgetGrade(10000), "heavy");
  assert.equal(budgetGrade(10001), "bloated");
  assert.equal(toolsAtTokens(1500).grade, "compact");
  assert.equal(toolsAtTokens(1501).grade, "lean");
  assert.equal(toolsAtTokens(4000).grade, "lean");
  assert.equal(toolsAtTokens(4001).grade, "heavy");
  assert.equal(toolsAtTokens(10000).grade, "heavy");
  assert.equal(toolsAtTokens(10001).grade, "bloated");
  const summary = summarizeTools(JSON_TOOLS);
  assert.equal(summary.tool_count, 16);
  assert.equal(summary.write_tool_count, 10);
  assert.equal(summary.grade, budgetGrade(summary.estimated_tokens));
  assert.equal(
    mcpBadgeUrl({ tool_count: 3, write_tool_count: 0, estimated_tokens: 850 }),
    "https://api.neomorphic.io/api/lab/v1/mcp-budget-badge.svg?tools=3&write=0&tokens=850",
  );
  assert.equal(mcpBadgeUrl(summary), `https://api.neomorphic.io/api/lab/v1/mcp-budget-badge.svg?tools=16&write=10&tokens=${summary.estimated_tokens}`);
  const sse = [
    ": ping",
    "event: message",
    "data: {\"jsonrpc\":\"2.0\",\"id\":2,",
    "data: \"result\":{\"tools\":[{\"name\":\"send\"}]}}",
    "",
  ].join("\n");
  const parsed = rpcResult(parseMcpMessages("text/event-stream", sse), 2);
  assert.equal(parsed.result.tools[0].name, "send");
  assert.equal(parseMcpUrlArg(["--mcp-url", "https://example.com/mcp"]), "https://example.com/mcp");
  assert.equal(parseMcpUrlArg(["--mcp-url=https://example.com/mcp"]), "https://example.com/mcp");
  assert.equal(parseMcpUrlArg(["--other"]), undefined);
  assert.throws(() => parseMcpUrlArg(["--mcp-url"]), (error) => error.code === "invalid_input" && error.reason === "mcp-url");
  assert.throws(() => parseMcpUrlArg(["--mcp-url="]), (error) => error.reason === "mcp-url");
});

test("an omitted mcp-url keeps the URL audit and writes no budget outputs", async () => {
  const site = await listen(aGrade);
  const dir = await mkdtemp(path.join(tmpdir(), "wire-check-mcp-skip-"));
  const outputPath = path.join(dir, "output.txt");
  const summaryPath = path.join(dir, "summary.md");
  try {
    const plain = await run({
      url: site.url,
      allowLoopback: true,
      checkBots: false,
      summaryPath,
      outputPath,
    });
    const blank = await run({
      url: site.url,
      mcpUrl: "",
      allowLoopback: true,
      checkBots: false,
      stepSummary: false,
    });
    assert.equal(plain.code, 0);
    assert.equal(plain.report.score, 100);
    assert.equal(plain.report.grade, "A");
    assert.equal(plain.report.mcpBudget, undefined);
    assert.equal(blank.report.mcpBudget, undefined);
    assert.equal(blank.report.score, plain.report.score);
    assert.deepEqual(blank.report.failingChecks, plain.report.failingChecks);
    const bare = plain.report.checks.find((item) => item.id === "bare_402");
    const llms = plain.report.checks.find((item) => item.id === "llms_txt");
    assert.equal(bare.pass, true);
    assert.equal(llms.pass, true);
    const output = await readFile(outputPath, "utf8");
    const summary = await readFile(summaryPath, "utf8");
    assert.equal(output.includes("mcp_tool_count"), false);
    assert.equal(output.includes("mcp_badge_url"), false);
    assert.equal(output.includes("pr_comment_markdown"), false);
    assert.equal(summary.includes("## MCP Budget"), false);
    assert.match(summary, /## Wire Check/);
    assert.equal(site.seen.some((hit) => hit.method === "POST"), false);
    assert.equal(site.seen.every((hit) => hit.method === "GET"), true);
  } finally {
    await site.close();
  }
});

test("JSON and SSE tools/list fill the badge outputs without changing the score", async () => {
  const json = await serveMcp("json", JSON_TOOLS);
  const sseTools = [{ name: "read" }, { name: "delete" }];
  const sse = await serveMcp("sse", sseTools);
  const dir = await mkdtemp(path.join(tmpdir(), "wire-check-mcp-"));
  const outputPath = path.join(dir, "output.txt");
  const summaryPath = path.join(dir, "summary.md");
  try {
    const before = await run({
      url: json.site.url,
      allowLoopback: true,
      checkBots: false,
      stepSummary: false,
    });
    const result = await run({
      url: json.site.url,
      mcpUrl: json.mcpUrl,
      allowLoopback: true,
      checkBots: false,
      summaryPath,
      outputPath,
    });
    const expected = summarizeTools(JSON_TOOLS);
    assert.equal(result.code, 0);
    assert.equal(result.report.score, 100);
    assert.equal(result.report.score, before.report.score);
    assert.deepEqual(result.report.failingChecks, before.report.failingChecks);
    assert.equal(result.report.checks.find((item) => item.id === "bare_402").pass, true);
    assert.equal(result.report.checks.find((item) => item.id === "llms_txt").pass, true);
    const budget = result.report.mcpBudget;
    assert.equal(budget.ok, true);
    assert.equal(budget.tool_count, 16);
    assert.equal(budget.write_tool_count, 10);
    assert.equal(budget.payload_bytes, expected.payload_bytes);
    assert.equal(budget.estimated_tokens, expected.estimated_tokens);
    assert.equal(budget.estimated_tokens, Math.ceil(budget.payload_bytes / 4));
    assert.equal(budget.grade, expected.grade);
    assert.equal(budget.badge_url, mcpBadgeUrl(expected));
    const encoded = encodeURIComponent(json.mcpUrl);
    const badgeLink = `[![MCP Tool Budget](${budget.badge_url})](https://api.neomorphic.io/api/lab/v1/mcp-budget?url=${encoded})`;
    assert.equal(budget.pr_comment_markdown.includes(badgeLink), true);
    assert.match(budget.pr_comment_markdown, /https:\/\/apify\.com\/epistemedeus\/mcp-tool-budget/);
    assert.match(budget.pr_comment_markdown, /hint, not proof of a write/);
    assert.equal(budget.pr_comment_markdown.includes("\u2014"), false);
    const output = parseMcpOutput(await readFile(outputPath, "utf8"));
    assert.equal(output.toolCount, "16");
    assert.equal(output.writeCount, "10");
    assert.equal(output.tokens, String(expected.estimated_tokens));
    assert.equal(output.grade, expected.grade);
    assert.equal(output.badge, budget.badge_url);
    assert.equal(output.comment, budget.pr_comment_markdown.replace(/\n$/, ""));
    const summary = await readFile(summaryPath, "utf8");
    assert.match(summary, /## Wire Check/);
    assert.match(summary, /## MCP Budget/);
    assert.match(summary, /https:\/\/apify\.com\/epistemedeus\/mcp-tool-budget/);
    assert.equal(json.calls.map((call) => call.rpcMethod).join(","), "initialize,notifications/initialized,tools/list");
    assert.equal(json.calls.every((call) => call.accept === "application/json, text/event-stream"), true);
    assert.equal(json.calls.every((call) => call.contentType === "application/json"), true);
    assert.equal(json.calls.every((call) => !call.cookie && !call.authorization), true);
    assert.equal(json.calls[0].protocol, "2025-03-26");
    assert.equal(json.calls[0].session, "");
    assert.equal(json.calls[1].protocol, "2025-06-18");
    assert.equal(json.calls[1].session, "sess-budget-1");
    assert.equal(json.calls[2].protocol, "2025-06-18");
    assert.equal(json.calls[2].session, "sess-budget-1");
    assert.equal(json.calls[2].rpcId, 2);
    assert.equal(json.site.seen.some((hit) => hit.method === "POST" && hit.path !== "/mcp"), false);
    assert.equal(json.site.seen.some((hit) => /tools\/call/.test(hit.path)), false);

    const streamed = await run({
      url: sse.site.url,
      mcpUrl: sse.mcpUrl,
      allowLoopback: true,
      checkBots: false,
      stepSummary: false,
    });
    const sseExpected = summarizeTools(sseTools);
    assert.equal(streamed.code, 0);
    assert.equal(streamed.report.score, 100);
    assert.equal(streamed.report.mcpBudget.tool_count, 2);
    assert.equal(streamed.report.mcpBudget.write_tool_count, 1);
    assert.equal(streamed.report.mcpBudget.estimated_tokens, sseExpected.estimated_tokens);
    assert.equal(streamed.report.mcpBudget.grade, sseExpected.grade);
    assert.equal(streamed.report.mcpBudget.badge_url, mcpBadgeUrl(sseExpected));
    assert.equal(sse.calls.map((call) => call.rpcMethod).join(","), "initialize,notifications/initialized,tools/list");
    assert.equal(sse.calls[1].rpcMethod, "notifications/initialized");
    assert.equal(sse.calls[2].session, "sess-budget-1");
    assert.match(streamed.report.mcpBudget.pr_comment_markdown, /https:\/\/api\.neomorphic\.io\/api\/lab\/v1\/mcp-budget\?url=/);
    assert.match(streamed.report.mcpBudget.pr_comment_markdown, /https:\/\/apify\.com\/epistemedeus\/mcp-tool-budget/);
  } finally {
    await json.site.close();
    await sse.site.close();
  }
});

test("the CLI flag and INPUT_MCP_URL both emit the badge", async () => {
  const flagged = await serveMcp("json", [{ name: "read" }, { name: "create" }]);
  const fromEnv = await serveMcp("json", [{ name: "read" }, { name: "create" }]);
  const flagDir = await mkdtemp(path.join(tmpdir(), "wire-check-mcp-flag-"));
  const envDir = await mkdtemp(path.join(tmpdir(), "wire-check-mcp-env-"));
  try {
    const flagRun = await spawnRun({
      PATH: process.env.PATH || "",
      NODE_TEST_CONTEXT: "child",
      WIRE_CHECK_ALLOW_LOOPBACK: "1",
      INPUT_URL: flagged.site.url,
      INPUT_FAIL_BELOW: "0",
      INPUT_CHECK_BOTS: "false",
      INPUT_GITHUB_STEP_SUMMARY: "true",
      GITHUB_OUTPUT: path.join(flagDir, "output.txt"),
      GITHUB_STEP_SUMMARY: path.join(flagDir, "summary.md"),
    }, ["--mcp-url", flagged.mcpUrl]);
    assert.equal(flagRun.code, 0);
    const flagOutput = parseMcpOutput(await readFile(path.join(flagDir, "output.txt"), "utf8"));
    const expected = summarizeTools([{ name: "read" }, { name: "create" }]);
    assert.equal(flagOutput.toolCount, "2");
    assert.equal(flagOutput.writeCount, "1");
    assert.equal(flagOutput.tokens, String(expected.estimated_tokens));
    assert.equal(flagOutput.grade, expected.grade);
    assert.equal(flagOutput.badge, mcpBadgeUrl(expected));
    assert.match(flagOutput.comment, /\[\!\[MCP Tool Budget\]/);
    const flagSummary = await readFile(path.join(flagDir, "summary.md"), "utf8");
    assert.match(flagSummary, /## MCP Budget/);
    assert.match(flagRun.stdout, /MCP Budget 2 tools, 1 write/);

    const envRun = await spawnRun({
      PATH: process.env.PATH || "",
      NODE_TEST_CONTEXT: "child",
      WIRE_CHECK_ALLOW_LOOPBACK: "1",
      INPUT_URL: fromEnv.site.url,
      INPUT_MCP_URL: fromEnv.mcpUrl,
      INPUT_FAIL_BELOW: "0",
      INPUT_CHECK_BOTS: "false",
      INPUT_GITHUB_STEP_SUMMARY: "false",
      GITHUB_OUTPUT: path.join(envDir, "output.txt"),
    });
    assert.equal(envRun.code, 0);
    const envOutput = parseMcpOutput(await readFile(path.join(envDir, "output.txt"), "utf8"));
    assert.equal(envOutput.badge, flagOutput.badge);
    assert.equal(envOutput.writeCount, "1");
    assert.equal(fromEnv.calls.filter((call) => call.rpcMethod === "tools/list").length, 1);

    const missing = await spawnRun({
      PATH: process.env.PATH || "",
      INPUT_URL: "https://example.com/",
    }, ["--mcp-url"]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /invalid_input: mcp-url/);
  } finally {
    await flagged.site.close();
    await fromEnv.site.close();
  }
});

test("a refused mcp-url exits 2 before any request, and a bad probe keeps the score", async () => {
  let hits = 0;
  const errors = [];
  const logs = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (line) => errors.push(String(line));
  console.log = (line) => logs.push(String(line));
  const sink = await listen((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("sink");
  });
  try {
    const blocked = await run({
      url: "https://example.com/",
      mcpUrl: "https://169.254.169.254/latest/meta-data",
      allowLoopback: true,
      stepSummary: false,
      requestImpl: async () => {
        hits += 1;
        return { status: 200, headers: { "content-type": "text/plain" }, body: "x" };
      },
    });
    assert.equal(blocked.code, 2);
    assert.equal(blocked.error.reason, "link_local");
    const creds = await run({
      url: "https://example.com/",
      mcpUrl: "https://user:s3cret-token@example.com/mcp",
      stepSummary: false,
      requestImpl: async () => {
        hits += 1;
        return { status: 200, headers: { "content-type": "text/plain" }, body: "x" };
      },
    });
    assert.equal(creds.code, 2);
    assert.equal(creds.error.reason, "credentials");
    const querySecret = await run({
      url: "https://example.com/",
      mcpUrl: "https://example.com/mcp?api_key=s3cret-token",
      stepSummary: false,
      requestImpl: async () => {
        hits += 1;
        return { status: 200, headers: { "content-type": "text/plain" }, body: "x" };
      },
    });
    assert.equal(querySecret.code, 2);
    assert.equal(querySecret.error.reason, "credentials");
    const fileUrl = await run({
      url: "https://example.com/",
      mcpUrl: "file:///etc/passwd",
      stepSummary: false,
      requestImpl: async () => {
        hits += 1;
        return { status: 200, headers: {}, body: "" };
      },
    });
    assert.equal(fileUrl.code, 2);
    assert.equal(fileUrl.error.reason, "scheme");
    const loopback = await run({
      url: "https://example.com/",
      mcpUrl: sink.url,
      allowLoopback: false,
      stepSummary: false,
      requestImpl: async () => {
        hits += 1;
        return { status: 200, headers: {}, body: "" };
      },
    });
    assert.equal(loopback.code, 2);
    assert.equal(loopback.error.reason, "scheme");
    assert.equal(sink.seen.length, 0);
    const httpsLoopback = await run({
      url: "https://example.com/",
      mcpUrl: "https://127.0.0.1/mcp",
      allowLoopback: true,
      stepSummary: false,
      requestImpl: async () => {
        hits += 1;
        return { status: 200, headers: {}, body: "" };
      },
    });
    assert.equal(httpsLoopback.code, 2);
    assert.equal(httpsLoopback.error.reason, "loopback");
    const dns = await run({
      url: "https://example.com/",
      mcpUrl: "https://mcp.example/mcp",
      stepSummary: false,
      resolve: async () => [{ address: "10.9.9.9", family: 4 }],
      requestImpl: async () => {
        hits += 1;
        return { status: 200, headers: {}, body: "" };
      },
    });
    assert.equal(dns.code, 2);
    assert.equal(dns.error.reason, "rfc1918");
    assert.equal(hits, 0);
    const text = `${errors.join("\n")}\n${logs.join("\n")}`;
    assert.equal(text.includes("s3cret-token"), false);
    assert.equal(text.includes("169.254.169.254"), false);
  } finally {
    console.error = originalError;
    console.log = originalLog;
    await sink.close();
  }

  let redirected = 0;
  const redirectSink = await listen((_req, res) => {
    redirected += 1;
    res.writeHead(200);
    res.end("no");
  });
  const redirectSite = await listen(async (req, res, url) => {
    if (req.method === "POST") {
      await readReqBody(req);
      res.writeHead(302, { location: `${redirectSink.url}latest` });
      res.end();
      return;
    }
    aGrade(req, res, url);
  });
  const slow = await listen(async (req, res, url) => {
    if (req.method === "POST") {
      await readReqBody(req);
      return;
    }
    aGrade(req, res, url);
  });
  const capped = await listen(async (req, res, url) => {
    if (req.method === "POST" && url.pathname === "/mcp") {
      const raw = await readReqBody(req);
      const message = JSON.parse(raw);
      if (message.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-budget-1" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fixture", version: "1" } },
        }));
        return;
      }
      if (message.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "content-length": "5000" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [] } }));
      return;
    }
    aGrade(req, res, url);
  });
  try {
    const moved = await run({
      url: redirectSite.url,
      mcpUrl: new URL("/mcp", redirectSite.url).href,
      allowLoopback: true,
      checkBots: false,
      stepSummary: false,
    });
    assert.equal(moved.code, 0);
    assert.equal(moved.report.score, 100);
    assert.equal(moved.report.mcpBudget.ok, false);
    assert.equal(moved.report.mcpBudget.badge_url, undefined);
    assert.equal(mcpCalls(redirectSite.seen).length, 1);
    assert.equal(redirected, 0);
    assert.equal(moved.report.mcpBudget.pr_comment_markdown.includes("mcp-budget-badge.svg"), false);
    assert.match(moved.report.mcpBudget.pr_comment_markdown, /https:\/\/apify\.com\/epistemedeus\/mcp-tool-budget/);

    const started = Date.now();
    const timed = await run({
      url: slow.url,
      mcpUrl: new URL("/mcp", slow.url).href,
      allowLoopback: true,
      checkBots: false,
      timeoutMs: 200,
      stepSummary: false,
    });
    assert.equal(timed.code, 0);
    assert.equal(timed.report.score, 100);
    assert.equal(timed.report.mcpBudget.ok, false);
    assert.equal(Date.now() - started < 2000, true);

    const oversized = await run({
      url: capped.url,
      mcpUrl: new URL("/mcp", capped.url).href,
      allowLoopback: true,
      checkBots: false,
      maxBodyBytes: 1000,
      stepSummary: false,
    });
    assert.equal(oversized.code, 0);
    assert.equal(oversized.report.score, 100);
    assert.equal(oversized.report.mcpBudget.ok, false);
    assert.equal(oversized.report.mcpBudget.tool_count, undefined);
  } finally {
    slow.drop();
    await slow.close();
    await redirectSite.close();
    await redirectSink.close();
    await capped.close();
  }
});

test("mapped and documentation addresses stay blocked", () => {
  assert.equal(assessAddress("::ffff:10.0.0.1").reason, "rfc1918");
  assert.equal(assessAddress("::ffff:169.254.169.254").reason, "link_local");
  assert.equal(assessAddress("2001:db8::1").reason, "documentation");
  assert.equal(assessAddress("8.8.8.8").blocked, false);
});

test("the root action stays dependency free and names the published repairs", () => {
  const files = [
    "run.mjs",
    "action.yml",
    "README.md",
    "test/run.test.mjs",
    ".github/workflows/test.yml",
    "protocol/README.md",
    "SOURCE.json",
  ];
  for (const relative of files) {
    const text = readFileSync(path.join(root, relative), "utf8");
    assert.equal(text.includes("\u2014"), false, relative);
    if (!relative.endsWith("run.test.mjs")) assert.equal(text.includes("og1"), false, relative);
  }
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  for (const href of [
    "https://samedaydesk.com/checkout?offer=agent_workflow",
    "https://samedaydesk.com/care/buy?offer=agent_front_door",
    "https://samedaydesk.com/checkout?offer=agent_mcp_server",
    "https://samedaydesk.com/care/buy?offer=machine_payment_route",
    "https://samedaydesk.com/care/buy?offer=agent_storefront",
    "https://samedaydesk.com/care/buy?offer=keep_it_working",
    "https://neomorphic.io/lab/leaderboard/?src=wire-check",
    "https://api.neomorphic.io/api/lab/v1/mcp-budget-badge.svg?url=https%3A%2F%2Fagents.samedaydesk.com%2Fmcp%2Fcompact",
    "comment: \"true\"",
    "$100/mo",
    "https://samedaydesk.com/api/wire-repair/badge.svg?url=https%3A%2F%2Fagents.samedaydesk.com",
    "https://neomorphic.io/lab/wire-check",
    "https://samedaydesk.com",
    "https://api.neomorphic.io/api/lab/v1/mcp-budget-badge.svg?tools=",
    "https://api.neomorphic.io/api/lab/v1/mcp-budget?url=",
    "https://apify.com/epistemedeus/mcp-tool-budget",
    "mcp-url: https://example.com/mcp",
    "pr_comment_markdown",
  ]) {
    assert.equal(readme.includes(href), true, href);
  }
  const action = readFileSync(path.join(root, "action.yml"), "utf8");
  assert.match(action, /^name: MCP wire check$/m);
  assert.match(action, /mcp-url:/);
  assert.match(action, /mcp_tool_count:/);
  assert.match(action, /mcp_write_tool_count:/);
  assert.match(action, /mcp_estimated_tokens:/);
  assert.match(action, /mcp_grade:/);
  assert.match(action, /mcp_badge_url:/);
  assert.match(action, /pr_comment_markdown:/);
  assert.match(action, /INPUT_MCP_URL:/);
  assert.match(action, /comment:/);
  assert.match(action, /default: "false"/);
  assert.match(action, /INPUT_COMMENT:/);
  assert.match(action, /GITHUB_TOKEN:/);
  const source = readFileSync(runPath, "utf8");
  const imports = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
  assert.equal(imports.length > 0, true);
  assert.equal(imports.every((item) => item.startsWith("node:")), true);
});

function commentReport(failing, extra = {}) {
  const ids = failing.length ? failing : ["origin", "llms_txt", "bare_402"];
  return {
    url: "https://example.com/",
    score: failing.length ? 40 : 100,
    grade: failing.length ? "F" : "A",
    failingChecks: [...failing],
    checks: ids.map((id) => ({
      id,
      pass: !failing.includes(id),
      skipped: false,
      points: 10,
      earned: failing.includes(id) ? 0 : 10,
      detail: `${id} fixture`,
    })),
    links: {
      wireCheck: "https://neomorphic.io/lab/wire-check?url=https%3A%2F%2Fexample.com%2F",
      diagnose: "https://samedaydesk.com/api/wire-repair/diagnose?url=https%3A%2F%2Fexample.com%2F",
    },
    ...extra,
  };
}

function githubApi() {
  const comments = [];
  const seen = [];
  let seq = 1;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const body = await readReqBody(req);
    const authorization = req.headers.authorization || "";
    seen.push({ method: req.method, path: url.pathname, authorization, body });
    if (authorization === "Bearer no-write") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Resource not accessible by integration" }));
      return;
    }
    if (authorization === "Bearer boom") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "unavailable" }));
      return;
    }
    if (req.method === "GET" && /\/issues\/\d+\/comments$/.test(url.pathname)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(comments.map((row) => ({ ...row }))));
      return;
    }
    if (req.method === "POST" && /\/issues\/\d+\/comments$/.test(url.pathname)) {
      const row = { id: seq, body: JSON.parse(body).body };
      seq += 1;
      comments.push(row);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify(row));
      return;
    }
    if (req.method === "PATCH" && /\/issues\/comments\/\d+$/.test(url.pathname)) {
      const id = Number(url.pathname.split("/").pop());
      const row = comments.find((item) => item.id === id);
      if (!row) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      row.body = JSON.parse(body).body;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(row));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("missing");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        seen,
        comments,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function pullEvent(number = 7) {
  const dir = await mkdtemp(path.join(tmpdir(), "wire-check-event-"));
  const eventPath = path.join(dir, "event.json");
  await writeFile(eventPath, JSON.stringify({ pull_request: { number } }));
  return eventPath;
}

test("published repairs keep all six prices and map each failing check", () => {
  assert.deepEqual(REPAIR_OFFERS.map((offer) => [offer.id, offer.usd, offer.price, offer.url]), [
    ["agent_workflow", 149, "$149", "https://samedaydesk.com/checkout?offer=agent_workflow"],
    ["agent_front_door", 249, "$249", "https://samedaydesk.com/care/buy?offer=agent_front_door"],
    ["agent_mcp_server", 349, "$349", "https://samedaydesk.com/checkout?offer=agent_mcp_server"],
    ["machine_payment_route", 499, "$499", "https://samedaydesk.com/care/buy?offer=machine_payment_route"],
    ["agent_storefront", 999, "$999", "https://samedaydesk.com/care/buy?offer=agent_storefront"],
    ["keep_it_working", 100, "$100/mo", "https://samedaydesk.com/care/buy?offer=keep_it_working"],
  ]);
  const pairs = [
    ["llms_txt_oversized", "agent_workflow"],
    ["ai_bots", "agent_workflow"],
    ["ai_bot_ua_blocked", "agent_workflow"],
    ["a2a_agent_card", "agent_workflow"],
    ["a2a_invalid_or_missing_card", "agent_workflow"],
    ["llms_txt", "agent_front_door"],
    ["llms_txt_missing", "agent_front_door"],
    ["endpoint_dead", "agent_front_door"],
    ["not_found", "agent_front_door"],
    ["mcp_server_card", "agent_front_door"],
    ["ai_catalog", "agent_front_door"],
    ["sep2127_missing_canonical_server_card", "agent_front_door"],
    ["sep2127_missing_ai_catalog", "agent_front_door"],
    ["auth_gated", "agent_mcp_server"],
    ["auth_required", "agent_mcp_server"],
    ["bare_402", "machine_payment_route"],
    ["payment_rail", "machine_payment_route"],
    ["cors_missing_payment_required", "machine_payment_route"],
    ["x402_header_overflow_8192", "machine_payment_route"],
    ["x402_header_over_6500", "machine_payment_route"],
    ["x402_missing_bazaar_extension", "agent_storefront"],
  ];
  for (const [checkId, offerId] of pairs) {
    const offer = offerForCheck(checkId);
    assert.equal(offer.id, offerId, checkId);
    const body = renderPullRequestComment(commentReport([checkId]));
    assert.equal(body.startsWith(COMMENT_MARKER), true, checkId);
    assert.equal(body.includes(offer.url), true, checkId);
    assert.equal(body.includes(`(${offer.price})`), true, checkId);
    assert.equal(body.includes(LEADERBOARD_URL), true, checkId);
    assert.equal(body.includes("\u2014"), false, checkId);
    assert.match(body, /This score is this run's HTTP read, and it is not a guarantee\./);
  }
  const payment = renderPullRequestComment(commentReport(["x402_header_over_6500", "bare_402"]));
  assert.match(payment, /offer=machine_payment_route/);
  assert.match(payment, /src=wire-check/);
  assert.match(payment, /\$499/);
  assert.match(payment, /\| Bare HTTP 402 \| fail \|/);
  const rankedIds = ["llms_txt_oversized", "llms_txt", "auth_required", "bare_402", "x402_missing_bazaar_extension"];
  const ranked = renderPullRequestComment(commentReport(rankedIds));
  assert.equal(recommendRepair(rankedIds).id, "agent_storefront");
  assert.match(ranked, /\| Next \| \[A shop AI agents can buy from\]\(https:\/\/samedaydesk\.com\/care\/buy\?offer=agent_storefront\) \(\$999\) \|/);
  assert.match(ranked, /\| llms\.txt \| fail \|/);
  for (const price of ["$149", "$249", "$349", "$499", "$999"]) assert.equal(ranked.includes(price), true, price);
  const clean = renderPullRequestComment(commentReport([]));
  assert.match(clean, /offer=keep_it_working/);
  assert.match(clean, /\$100\/mo/);
  assert.match(clean, /\| Failing checks \| none \|/);
  assert.equal(clean.includes("offer=agent_storefront"), false);
  assert.equal(clean.includes("offer=machine_payment_route"), false);
});

test("a sticky comment is created once and then updated in place", async () => {
  const github = await githubApi();
  const eventPath = await pullEvent(7);
  try {
    const created = await syncStickyComment({
      comment: true,
      allowLoopback: true,
      eventPath,
      token: "test-token",
      repository: "acme/widget",
      apiUrl: github.url,
      eventName: "pull_request",
      body: renderPullRequestComment(commentReport(["bare_402"])),
    });
    assert.equal(created.posted, true);
    assert.equal(created.updated, false);
    assert.equal(created.id, 1);
    assert.equal(github.comments.length, 1);
    assert.equal(github.comments[0].body.includes(COMMENT_MARKER), true);
    assert.match(github.comments[0].body, /offer=machine_payment_route/);
    assert.equal(github.comments[0].body.includes("test-token"), false);
    const updated = await syncStickyComment({
      comment: true,
      allowLoopback: true,
      eventPath,
      token: "test-token",
      repository: "acme/widget",
      apiUrl: github.url,
      eventName: "pull_request",
      body: renderPullRequestComment(commentReport(["llms_txt_missing"])),
    });
    assert.equal(updated.posted, true);
    assert.equal(updated.updated, true);
    assert.equal(updated.id, 1);
    assert.equal(github.comments.length, 1);
    assert.match(github.comments[0].body, /offer=agent_front_door/);
    assert.match(github.comments[0].body, /\$249/);
    assert.equal(github.comments[0].body.includes("offer=machine_payment_route"), false);
    assert.equal(github.comments[0].body.startsWith(COMMENT_MARKER), true);
    assert.equal(github.seen.filter((hit) => hit.method === "POST").length, 1);
    assert.equal(github.seen.filter((hit) => hit.method === "PATCH").length, 1);
    assert.equal(github.seen.every((hit) => hit.authorization === "Bearer test-token"), true);
    assert.equal(github.seen.find((hit) => hit.method === "POST").path, "/repos/acme/widget/issues/7/comments");
    assert.equal(github.seen.find((hit) => hit.method === "PATCH").path, "/repos/acme/widget/issues/comments/1");
  } finally {
    await github.close();
  }
});

test("comment skips without a token, off a pull request, and without pull-requests write", async () => {
  const site = await listen(aGrade);
  const github = await githubApi();
  const eventPath = await pullEvent(9);
  const base = {
    url: site.url,
    allowLoopback: true,
    checkBots: false,
    stepSummary: false,
  };
  try {
    const missing = await run({
      ...base,
      comment: true,
      env: {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: "acme/widget",
        GITHUB_API_URL: github.url,
      },
    });
    assert.equal(missing.code, 0);
    assert.equal(missing.report.score, 100);
    assert.equal(missing.comment.posted, false);
    assert.equal(missing.comment.reason, "missing_token");
    assert.equal(github.seen.length, 0);

    const push = await run({
      ...base,
      env: {
        INPUT_COMMENT: "true",
        GITHUB_TOKEN: "test-token",
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: "acme/widget",
        GITHUB_API_URL: github.url,
      },
    });
    assert.equal(push.code, 0);
    assert.equal(push.report.score, 100);
    assert.equal(push.comment.reason, "not_pull_request");
    assert.equal(github.seen.length, 0);

    const denied = await run({
      ...base,
      env: {
        INPUT_COMMENT: "true",
        GITHUB_TOKEN: "no-write",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: "acme/widget",
        GITHUB_API_URL: github.url,
      },
    });
    assert.equal(denied.code, 0);
    assert.equal(denied.report.score, 100);
    assert.equal(denied.comment.posted, false);
    assert.equal(denied.comment.reason, "pull_requests_write");
    assert.equal(github.seen.length, 1);
    assert.equal(github.seen[0].method, "GET");

    const broken = await run({
      ...base,
      env: {
        INPUT_COMMENT: "true",
        GITHUB_TOKEN: "boom",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: "acme/widget",
        GITHUB_API_URL: github.url,
      },
    });
    assert.equal(broken.code, 0);
    assert.equal(broken.report.score, 100);
    assert.equal(broken.comment.reason, "request_failed");
  } finally {
    await site.close();
    await github.close();
  }
});

async function serveBareAndMcp() {
  const tools = [{ name: "read" }, { name: "send" }];
  const site = await listen(async (req, res, url) => {
    if (req.method === "POST" && url.pathname === "/mcp") {
      const message = JSON.parse(await readReqBody(req));
      if (message.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-comment" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          },
        }));
        return;
      }
      if (message.method === "notifications/initialized") {
        res.writeHead(202, { "content-type": "application/json" });
        res.end("");
        return;
      }
      if (message.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools } }));
        return;
      }
    }
    if (url.pathname === "/") {
      res.writeHead(402, { "content-type": "text/plain" });
      res.end("credit");
      return;
    }
    aGrade(req, res, url);
  });
  return { site, tools, mcpUrl: new URL("/mcp", site.url).href };
}

test("a pull request run posts the audit and badge, then updates that comment", async () => {
  const served = await serveBareAndMcp();
  const github = await githubApi();
  const eventPath = await pullEvent(11);
  const env = {
    INPUT_COMMENT: "true",
    GITHUB_TOKEN: "test-token",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: "acme/widget",
    GITHUB_API_URL: github.url,
  };
  try {
    const first = await run({
      url: served.site.url,
      mcpUrl: served.mcpUrl,
      allowLoopback: true,
      checkBots: false,
      stepSummary: false,
      env,
    });
    const budget = summarizeTools(served.tools);
    assert.equal(first.code, 0);
    assert.equal(first.report.score, 100);
    assert.equal(first.report.failingChecks.includes("bare_402"), true);
    assert.equal(first.report.checks.find((item) => item.id === "llms_txt").pass, true);
    assert.equal(first.comment.posted, true);
    assert.equal(first.comment.updated, false);
    assert.equal(github.comments.length, 1);
    const body = github.comments[0].body;
    assert.equal(body, renderPullRequestComment(first.report));
    assert.equal(body.startsWith(COMMENT_MARKER), true);
    assert.match(body, /\| llms\.txt \| pass \|/);
    assert.match(body, /\| Bare HTTP 402 \| fail \|/);
    assert.match(body, /offer=machine_payment_route/);
    assert.match(body, /\(\$499\)/);
    assert.match(body, /src=wire-check/);
    assert.match(body, new RegExp(`mcp-budget-badge\\.svg\\?tools=${budget.tool_count}&write=${budget.write_tool_count}&tokens=${budget.estimated_tokens}`));
    assert.match(body, /\| Estimated tokens \|/);
    assert.match(body, /\| Tools \| 2 \|/);
    assert.match(body, /\| Write tools \| 1 \|/);
    assert.equal(body.includes("\u2014"), false);
    assert.equal(body.includes("test-token"), false);

    const second = await run({
      url: served.site.url,
      mcpUrl: served.mcpUrl,
      allowLoopback: true,
      checkBots: false,
      stepSummary: false,
      env,
    });
    assert.equal(second.code, 0);
    assert.equal(second.comment.posted, true);
    assert.equal(second.comment.updated, true);
    assert.equal(second.comment.id, first.comment.id);
    assert.equal(github.comments.length, 1);
    assert.equal(github.comments[0].body.startsWith(COMMENT_MARKER), true);
    assert.equal(github.seen.filter((hit) => hit.method === "POST").length, 1);
    assert.equal(github.seen.filter((hit) => hit.method === "PATCH").length, 1);
  } finally {
    await served.site.close();
    await github.close();
  }
});

test("an omitted comment input stays quiet and keeps the previous outputs", async () => {
  const served = await serveMcp("json", [{ name: "read" }, { name: "create" }]);
  const github = await githubApi();
  const eventPath = await pullEvent(4);
  const dir = await mkdtemp(path.join(tmpdir(), "wire-check-quiet-"));
  const outputPath = path.join(dir, "output.txt");
  const env = {
    GITHUB_TOKEN: "test-token",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: "acme/widget",
    GITHUB_API_URL: github.url,
  };
  try {
    const quiet = await run({
      url: served.site.url,
      mcpUrl: served.mcpUrl,
      allowLoopback: true,
      checkBots: false,
      stepSummary: false,
      outputPath,
      env,
    });
    assert.equal(quiet.code, 0);
    assert.equal(quiet.comment.reason, "comment_disabled");
    assert.equal(quiet.report.score, 100);
    assert.equal(quiet.report.mcpBudget.tool_count, 2);
    assert.equal(quiet.report.mcpBudget.write_tool_count, 1);
    assert.equal(github.seen.length, 0);
    const output = parseMcpOutput(await readFile(outputPath, "utf8"));
    assert.equal(output.badge, quiet.report.mcpBudget.badge_url);
    assert.equal(output.comment, quiet.report.mcpBudget.pr_comment_markdown.replace(/\n$/, ""));
    assert.match(output.comment, /mcp-budget-badge\.svg\?tools=2&write=1&tokens=/);
    assert.equal(output.comment.includes(COMMENT_MARKER), false);

    const explicit = await run({
      url: served.site.url,
      allowLoopback: true,
      checkBots: false,
      stepSummary: false,
      comment: "false",
      env,
    });
    assert.equal(explicit.code, 0);
    assert.equal(explicit.comment.reason, "comment_disabled");
    assert.equal(explicit.report.mcpBudget, undefined);
    assert.equal(github.seen.length, 0);
  } finally {
    await served.site.close();
    await github.close();
  }
});
