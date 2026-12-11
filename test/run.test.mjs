import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { assessAddress, gradeFor, run } from "../run.mjs";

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

function spawnRun(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runPath], { env });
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
    assert.match(size.detail, /One line for your customers' AI/);
    assert.match(size.detail, /https:\/\/samedaydesk\.com\/care\/buy\?offer=agent_front_door/);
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
    "https://samedaydesk.com/api/wire-repair/badge.svg?url=https%3A%2F%2Fagents.samedaydesk.com",
    "https://neomorphic.io/lab/wire-check",
    "https://samedaydesk.com",
  ]) {
    assert.equal(readme.includes(href), true, href);
  }
  const action = readFileSync(path.join(root, "action.yml"), "utf8");
  assert.match(action, /^name: MCP wire check$/m);
  const source = readFileSync(runPath, "utf8");
  const imports = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
  assert.equal(imports.length > 0, true);
  assert.equal(imports.every((item) => item.startsWith("node:")), true);
});
