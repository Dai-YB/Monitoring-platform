import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { ProbeRunner } from "../lib/attempt.ts";
import { fetchBalance } from "../lib/balance.ts";
import { classifyAuthHint, classifyResponse } from "../lib/classify.ts";
import { fetchModels, fetchPricing, fetchWithUserToken } from "../lib/models.ts";
import { httpRequest } from "../lib/net.ts";
import { probeKey } from "../lib/probe.ts";
import { buildProbeRequest, TOKEN_LADDER } from "../lib/request.ts";
import { testKey, refreshBalance } from "../lib/upstream.ts";
import { BROWSER_UA, claudeUserAgent, DEFAULT_CC_VERSION, DEFAULT_USER_AGENT, SDK_UA, userAgentError } from "../lib/user-agent.ts";

const BASE = "https://relay.test";
const KEY = "test-key";
const CUSTOM = "My-Client/3.0 (Windows; x86_64)";
const site = (kind, user_agent = "") => ({ kind, user_agent, base_url: BASE, access_token: "", newapi_user_id: "" });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const failure = (message, status = 403) => json({ error: { message } }, status);
const completion = (shape) => ({
  responses: { object: "response", output_text: "Hi", status: "completed" },
  anthropic: { type: "message", content: [{ type: "text", text: "Hi" }] },
  gemini: { candidates: [{ content: { parts: [{ text: "Hi" }] } }] },
})[shape];

function mockFetch(t, respond) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const call = { url: String(url), path: new URL(url).pathname, headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    return respond(call, calls.length);
  });
  return calls;
}

function result(message, status = 403, headers = {}) {
  const body = { error: { message } };
  return { body, text: JSON.stringify(body), status, ok: status < 400, sse: false, networkError: false, timedOut: false, headers: new Headers(headers), latency: 1 };
}

function assertUa(calls, expected) {
  assert.ok(calls.length > 0);
  for (const c of calls) assert.equal(c.headers.get("user-agent"), expected, c.path);
}

for (const headers of [undefined, {}, { "user-agent": "   " }, new Headers({ "User-Agent": "" }), [["Accept", "application/json"]]]) {
  test(`HTTP helper supplies default UA for ${JSON.stringify(headers)}`, async (t) => {
    const calls = mockFetch(t, () => json({ ok: true }));
    assert.equal((await httpRequest(BASE, { headers })).ok, true);
    assertUa(calls, DEFAULT_USER_AGENT);
  });
}

for (const headers of [{ "uSeR-aGeNt": CUSTOM, Authorization: "Bearer test" }, new Headers({ "User-Agent": CUSTOM, Authorization: "Bearer test" }), [["user-agent", CUSTOM], ["authorization", "Bearer test"]]]) {
  test("HTTP helper preserves custom UA and authentication without mutating headers", async (t) => {
    const before = [...new Headers(headers)];
    const calls = mockFetch(t, () => json({}));
    await httpRequest(BASE, { headers });
    assertUa(calls, CUSTOM);
    assert.equal(calls[0].headers.get("authorization"), "Bearer test");
    assert.deepEqual([...new Headers(headers)], before);
  });
}

test("HTTP helper sends the Codex Windows UA over a real local connection", async (t) => {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ua: req.headers["user-agent"] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const r = await httpRequest(`http://127.0.0.1:${server.address().port}`, {});
  assert.equal(r.body.ua, DEFAULT_USER_AGENT);
});

for (const shape of ["responses", "anthropic", "gemini"]) {
  test(`${shape}: all token limits use streaming and the default UA`, () => {
    for (const tokens of TOKEN_LADDER[shape]) {
      const req = buildProbeRequest(shape, BASE, KEY, "test-model", { tokens, ua: "default", ccVersion: DEFAULT_CC_VERSION, strict: false });
      const headers = new Headers(req.init.headers);
      assert.equal(headers.get("user-agent"), DEFAULT_USER_AGENT);
      assert.equal(headers.get("accept"), "text/event-stream");
      if (shape === "gemini") assert.equal(req.url, `${BASE}/v1beta/models/test-model:streamGenerateContent?alt=sse`);
      else assert.equal(JSON.parse(req.init.body).stream, true);
    }
  });
  test(`${shape}: explicit UA overrides every compatibility mode`, () => {
    for (const ua of ["default", "claude", "browser", "sdk"]) {
      const req = buildProbeRequest(shape, BASE, KEY, "test-model", { tokens: TOKEN_LADDER[shape][0], ua, ccVersion: "9.9.9", strict: true, userAgent: CUSTOM });
      assert.equal(new Headers(req.init.headers).get("user-agent"), CUSTOM);
    }
  });
}

test("UA validation rejects controls, Unicode, nonstrings and oversized input before trimming", () => {
  for (const value of [null, 42, {}, "x\r\nInjected: 1", "x\n", "\tx", "x\0", "客户端", "x\x7f", "x".repeat(513)]) assert.ok(userAgentError(value), String(value));
  for (const value of [undefined, "", "  ", DEFAULT_USER_AGENT, CUSTOM, "x".repeat(512)]) assert.equal(userAgentError(value), null);
});

for (const status of [400, 401, 403]) {
  for (const message of ["User-Agent is not allowed", "unsupported_client", "This client is not allowed", "invalid user agent", "该客户端不支持", "User-Agent 不合法"]) {
    test(`${status} ${message}: client gate is inconclusive, not key rejection`, () => {
      const r = result(message, status);
      const c = classifyResponse("responses", r);
      assert.equal(c.outcome, "blocked");
      assert.equal(c.uaFixable, true);
      assert.equal(classifyAuthHint(r), null);
    });
  }
}

test("plain-text UA rejections are recognized before generic HTTP 403", () => {
  const r = { ...result(""), body: "User-Agent not allowed", text: "User-Agent not allowed" };
  assert.equal(classifyResponse("responses", r).outcome, "blocked");
});

test("real authentication rejection remains dead and IP restrictions never rotate UA", () => {
  assert.equal(classifyResponse("responses", result("Invalid API key", 401)).outcome, "dead");
  assert.equal(classifyAuthHint(result("Invalid API key", 401)).outcome, "dead");
  const c = classifyResponse("responses", result("Your IP is not allowed; User-Agent invalid"));
  assert.equal(c.outcome, "blocked");
  assert.notEqual(c.uaFixable, true);
});

test("Cloudflare challenge does not trigger UA fallback", async (t) => {
  const calls = mockFetch(t, () => new Response("<html>Just a moment challenge-platform captcha</html>", { status: 403 }));
  const runner = new ProbeRunner(BASE, KEY, Date.now() + 45000, 16);
  const r = await runner.combo("responses", "gpt-4o-mini");
  assert.equal(r.c.outcome, "blocked");
  assert.equal(calls.length, 1);
});

test("default mode falls back only on client rejection and logs each actual UA", async (t) => {
  const calls = mockFetch(t, (c) => c.headers.get("user-agent") === SDK_UA ? json(completion("responses")) : failure("User-Agent not allowed"));
  const runner = new ProbeRunner(BASE, KEY, Date.now() + 45000, 16);
  assert.equal((await runner.combo("responses", "gpt-4o-mini")).c.outcome, "ok");
  assert.deepEqual(calls.map((c) => c.headers.get("user-agent")), [DEFAULT_USER_AGENT, BROWSER_UA, SDK_UA]);
  assert.deepEqual(runner.attempts.map((a) => a.user_agent), [DEFAULT_USER_AGENT, BROWSER_UA, SDK_UA]);
});

test("custom UA never rotates on a client rejection", async (t) => {
  const calls = mockFetch(t, () => failure("User-Agent not allowed"));
  const runner = new ProbeRunner(BASE, KEY, Date.now() + 45000, 16, CUSTOM);
  assert.equal((await runner.combo("responses", "gpt-4o-mini")).c.outcome, "blocked");
  assert.equal(calls.length, 1);
  assertUa(calls, CUSTOM);
});

test("client fallback observes the existing global call budget", async (t) => {
  const calls = mockFetch(t, () => failure("User-Agent not allowed"));
  const runner = new ProbeRunner(BASE, KEY, Date.now() + 45000, 1);
  await runner.combo("responses", "gpt-4o-mini");
  assert.equal(calls.length, 1);
});

test("Claude Code-only fallback adapts identity while keeping Codex as the first UA", async (t) => {
  const calls = mockFetch(t, (c) => c.headers.get("user-agent") === claudeUserAgent() && c.body.metadata ? json(completion("anthropic")) : failure("Only Claude Code clients are allowed"));
  const runner = new ProbeRunner(BASE, KEY, Date.now() + 45000, 16);
  assert.equal((await runner.combo("anthropic", "claude-haiku-4-5")).c.outcome, "ok");
  assert.deepEqual(calls.map((c) => c.headers.get("user-agent")), [DEFAULT_USER_AGENT, claudeUserAgent()]);
});

test("Claude Code version fallback uses the requested version", async (t) => {
  const calls = mockFetch(t, (c) => c.headers.get("user-agent") === claudeUserAgent("2.5.0") ? json(completion("anthropic")) : failure("Claude Code version required: minimum 2.5.0"));
  const runner = new ProbeRunner(BASE, KEY, Date.now() + 45000, 16);
  assert.equal((await runner.combo("anthropic", "claude-haiku-4-5")).c.outcome, "ok");
  assert.equal(calls.length, 2);
});

for (const message of ["Only Claude Code clients are allowed", "Claude Code version required: minimum 2.5.0"]) {
  test(`fixed UA survives ${message} without reporting key dead`, async (t) => {
    const calls = mockFetch(t, () => failure(message));
    const r = await probeKey(BASE, KEY, { models: ["gpt-4o-mini"], ratios: [], preferred: [], hint: null, userAgent: CUSTOM });
    assert.equal(r.state, "error");
    assert.equal(r.rejected, false);
    assertUa(calls, CUSTOM);
  });
}

test("custom UA and streaming survive a Responses parameter retry", async (t) => {
  const calls = mockFetch(t, (_c, n) => n === 1 ? failure("max_output_tokens is not supported", 400) : new Response('data: {"type":"response.output_text.delta","delta":"Hi"}\n\n', { headers: { "content-type": "text/event-stream" } }));
  const runner = new ProbeRunner(BASE, KEY, Date.now() + 45000, 16, CUSTOM);
  assert.equal((await runner.combo("responses", "gpt-4o-mini")).c.outcome, "ok");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.max_output_tokens, 128);
  assert.equal(calls[1].body.max_output_tokens, undefined);
  for (const c of calls) {
    assert.equal(c.path, "/v1/responses");
    assert.deepEqual(c.body.input, [{ role: "user", content: [{ type: "input_text", text: "hi" }] }]);
    assert.deepEqual(c.body.reasoning, { effort: "medium" });
    assert.equal(c.body.stream, true);
    assert.equal(c.body.store, false);
    assert.equal(c.headers.get("originator"), "codex_cli_rs");
    assert.equal(c.headers.get("version"), "0.180.0");
    assert.equal(c.headers.get("openai-beta"), "responses=experimental");
    assert.equal(c.headers.get("accept"), "text/event-stream");
  }
  assertUa(calls, CUSTOM);
});

for (const [model, route, event] of [
  ["claude-haiku-4-5", "/v1/messages", { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } }],
  ["gemini-2.5-flash", "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse", completion("gemini")],
]) {
  for (const fallback of [false, true]) {
    test(`${model} streams over ${fallback ? "Responses after a native failure" : "its native endpoint"}`, async (t) => {
      const calls = mockFetch(t, (_c, n) => {
        if (fallback && n === 1) return failure("Endpoint not found", 404);
        const data = fallback ? { type: "response.output_text.delta", delta: "Hi" } : event;
        return new Response(`data: ${JSON.stringify(data)}\n\n`, { headers: { "content-type": "text/event-stream" } });
      });
      const r = await probeKey(BASE, KEY, { models: [model], ratios: [], preferred: [], hint: null });
      assert.equal(r.state, "ok");
      assert.deepEqual(calls.map((c) => c.url), fallback ? [BASE + route, BASE + "/v1/responses"] : [BASE + route]);
      for (const c of calls) {
        assert.equal(c.headers.get("accept"), "text/event-stream");
        if (!c.path.startsWith("/v1beta/")) assert.equal(c.body.stream, true);
      }
    });
  }
}

test("a successful models response alone never counts as a live key", async (t) => {
  mockFetch(t, () => json({ data: [{ id: "gpt-4o-mini" }] }));
  const r = await probeKey(BASE, KEY, { models: ["gpt-4o-mini"], ratios: [], preferred: [], hint: null });
  assert.notEqual(r.state, "ok");
});

for (const userAgent of ["", CUSTOM]) {
  test(`models authentication retry preserves ${userAgent || "default UA"}`, async (t) => {
    const calls = mockFetch(t, (c) => c.headers.has("x-api-key") ? json({ data: [{ id: "claude-haiku-4-5" }] }) : failure("Invalid API key", 401));
    assert.deepEqual((await fetchModels(BASE, KEY, userAgent)).models, ["claude-haiku-4-5"]);
    assert.equal(calls.length, 2);
    assertUa(calls, userAgent || DEFAULT_USER_AGENT);
  });
  test(`user-token authentication retry preserves ${userAgent || "default UA"}`, async (t) => {
    const calls = mockFetch(t, (c) => c.headers.get("authorization") === "Bearer test-token" ? json({ data: {} }) : failure("Unauthorized", 401));
    await fetchWithUserToken(BASE + "/api/user/self", "test-token", "123", userAgent);
    assert.equal(calls.length, 2);
    for (const c of calls) assert.equal(c.headers.get("new-api-user"), "123");
    assertUa(calls, userAgent || DEFAULT_USER_AGENT);
  });
  for (const kind of ["newapi", "sub2api", "openai"]) {
    test(`${kind} full test and balance refresh use ${userAgent || "default UA"}`, async (t) => {
      const calls = mockFetch(t, (c) => {
        if (c.path === "/v1/models") return json({ data: [{ id: "gpt-4o-mini" }] });
        if (c.path === "/api/pricing") return json({ group_ratio: { default: 1 }, data: [] });
        if (c.path === "/v1/sub2api/billing") return json({ effective_rate_multiplier: 1 });
        if (c.path === "/v1/usage") return json({ balance: 10, model_stats: [{ model: "gpt-4o-mini", requests: 1 }] });
        if (c.path === "/v1/dashboard/billing/subscription") return json({ hard_limit_usd: 10 });
        if (c.path === "/v1/dashboard/billing/usage") return json({ total_usage: 100 });
        if (c.path === "/v1/responses") return json(completion("responses"));
        throw new Error(`Unexpected path ${c.path}`);
      });
      const r = await testKey(site(kind, userAgent), KEY, "");
      assert.equal(r.state, "ok");
      assert.equal(r.probe.attempts[0].user_agent, userAgent || DEFAULT_USER_AGENT);
      assert.ok((await refreshBalance(site(kind, userAgent), KEY)).balance_usd > 0);
      assertUa(calls, userAgent || DEFAULT_USER_AGENT);
    });
  }
  test(`New-API pricing and account balance use ${userAgent || "default UA"}`, async (t) => {
    const calls = mockFetch(t, (c) => {
      if (c.path === "/api/status") return json({ data: { quota_per_unit: 500000 } });
      if (c.headers.get("authorization") !== "Bearer test-token") return failure("Unauthorized", 401);
      return c.path === "/api/user/self" ? json({ data: { quota: 1000000 } }) : json({ group_ratio: { default: 1 }, data: [] });
    });
    assert.equal((await fetchPricing(BASE, KEY, "newapi", "", "test-token", "123", userAgent)).groupRatio, 1);
    assert.equal((await fetchBalance(BASE, KEY, { ...site("newapi", userAgent), access_token: "test-token", newapi_user_id: "123" })).balance_usd, 2);
    assert.equal(calls.length, 5);
    assertUa(calls, userAgent || DEFAULT_USER_AGENT);
  });
  test(`billing fallback endpoints all use ${userAgent || "default UA"}`, async (t) => {
    const calls = mockFetch(t, (c) => c.path === "/dashboard/billing/credit_grants" ? json({ total_available: 5 }) : failure("Not found", 404));
    assert.equal((await fetchBalance(BASE, KEY, site("openai", userAgent))).balance_usd, 5);
    assert.equal(calls.length, 3);
    assertUa(calls, userAgent || DEFAULT_USER_AGENT);
  });
}
