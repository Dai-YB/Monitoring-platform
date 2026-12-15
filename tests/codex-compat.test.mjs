import assert from "node:assert/strict";
import test from "node:test";
import { classifyAuthHint, classifyResponse } from "../lib/classify.ts";
import { httpRequest } from "../lib/net.ts";
import { probeKey } from "../lib/probe.ts";
import { BROWSER_UA, DEFAULT_USER_AGENT } from "../lib/user-agent.ts";

const BASE = "https://relay.test";
const gate = "This account only allows Codex official clients";
const input = { models: ["gpt-test"], ratios: [], preferred: [], hint: null };
const errorBody = (message) => ({ error: { message, type: "forbidden_error" } });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const responseBody = { object: "response", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Hi" }] }] };

function mock(t, reply) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const call = { path: new URL(url).pathname, ua: new Headers(init.headers).get("user-agent") };
    calls.push(call);
    return reply(call);
  });
  return calls;
}

for (const message of [gate, "Only Codex CLI clients are supported", "Your Codex version (0.174.0) exceeds the maximum allowed version (0.170.0).", "仅允许 Codex 官方客户端"]) {
  test(`explicit Codex restriction is not a generic UA rejection: ${message}`, async (t) => {
    mock(t, () => json(errorBody(message), 403));
    const r = await httpRequest(BASE, {});
    assert.equal(classifyResponse("responses", r).outcome, "codexOnly");
    assert.equal(classifyResponse("responses", r).uaFixable, undefined);
    assert.equal(classifyAuthHint(r), null);
  });
}

for (const contentType of ["application/json", "text/event-stream"]) {
  for (const suffix of [
    'event: error\ndata: {"error":{"message":"Upstream request failed","type":"upstream_error"}}\n\n',
    'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"message":"Upstream request failed"}}}\n\n',
  ]) {
    test(`mixed JSON + SSE error preserves the original rejection (${contentType}, ${suffix.slice(0, 25)})`, async (t) => {
      const body = { ...errorBody(gate), detail: { escaped: 'braces } and quotes " and slash \\' } };
      mock(t, () => new Response(JSON.stringify(body) + suffix, { status: 403, headers: { "content-type": contentType } }));
      const r = await httpRequest(BASE, {});
      const c = classifyResponse("responses", r);
      assert.equal(c.outcome, "codexOnly");
      assert.equal(c.message, gate);
      assert.equal(r.sse, false);
      assert.deepEqual(r.body, body);
    });
  }
}

test("a success-looking JSON prefix cannot conceal a trailing SSE error", async (t) => {
  mock(t, () => new Response(JSON.stringify(responseBody) + 'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"message":"Upstream request failed"}}}\n\n', { headers: { "content-type": "text/event-stream" } }));
  assert.notEqual(classifyResponse("responses", await httpRequest(BASE, {})).outcome, "ok");
});

for (const userAgent of [undefined, DEFAULT_USER_AGENT, BROWSER_UA, "codex_cli_rs/0.173.0 (Windows 10.0.26100; x86_64) WindowsTerminal"]) {
  test(`OpenAI probes use Responses regardless of UA (${userAgent || "default"})`, async (t) => {
    const calls = mock(t, () => new Response('data: {"type":"response.output_text.delta","delta":"Hi"}\n\n', { headers: { "content-type": "text/event-stream" } }));
    const r = await probeKey(BASE, "test-key", { ...input, userAgent });
    assert.equal(r.state, "ok");
    assert.equal(r.summary.endpoint, "/v1/responses");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { path: "/v1/responses", ua: userAgent || DEFAULT_USER_AGENT });
  });
}

test("a missing Responses route is inconclusive and never falls back to chat", async (t) => {
  const calls = mock(t, () => json(errorBody("Endpoint not found"), 404));
  const r = await probeKey(BASE, "test-key", input);
  assert.equal(r.state, "error");
  assert.equal(r.rejected, false);
  assert.deepEqual(calls.map((c) => c.path), ["/v1/responses"]);
});

for (const userAgent of [undefined, BROWSER_UA]) {
  test(`Codex-only rejection remains inconclusive without generic UA rotation (${userAgent || "default"})`, async (t) => {
    const calls = mock(t, () => json(errorBody(gate), 403));
    const r = await probeKey(BASE, "test-key", { ...input, userAgent });
    assert.equal(r.state, "error");
    assert.equal(r.rejected, false);
    assert.equal(calls.length, 1);
    assert.ok(calls.every((c) => c.ua === (userAgent || DEFAULT_USER_AGENT)));
    assert.ok(r.summary.attempts.every((a) => a.outcome === "codexOnly"));
    assert.match(r.error, /Codex 客户端校验未通过/);
  });
}

for (const contentType of ["text/event-stream", "application/json"]) {
  test(`a split text delta stops the read even when labeled ${contentType}`, async (t) => {
    const chunks = [
      'data: {"type":"response.created"}\n\n',
      'data: {"type":"response.output_item.added","item":{"content":[]}}\n\n',
      'event: response.output_text.delta\r\ndata: {"del',
      'ta":"Hi"}\r\n\r\n',
    ];
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        if (chunks.length) controller.enqueue(new TextEncoder().encode(chunks.shift()));
        else controller.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    mock(t, () => new Response(stream, { headers: { "content-type": contentType } }));
    const r = await probeKey(BASE, "test-key", input);
    assert.equal(r.state, "ok");
    assert.equal(chunks.length, 0);
    assert.equal(cancelled, true);
  });
}

test("empty output metadata cannot hide a later quota error", async (t) => {
  mock(t, () => new Response(
    'data: {"type":"response.content_part.added","part":{"text":""}}\n\n' +
    'data: {"type":"response.failed","response":{"error":{"code":"insufficient_quota","message":"余额不足"}}}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ));
  const r = await probeKey(BASE, "test-key", input);
  assert.equal(r.state, "no_quota");
  assert.equal(r.error, "余额不足");
});

test("an empty stream is inconclusive", async (t) => {
  mock(t, () => new Response('data: {"type":"response.completed","response":{"output":[]}}\n\ndata: [DONE]\n\n'));
  const r = await probeKey(BASE, "test-key", input);
  assert.equal(r.state, "error");
  assert.equal(r.rejected, false);
});

test("a stream-only rejection does not trigger an identical retry", async (t) => {
  const calls = mock(t, () => new Response(JSON.stringify(errorBody("stream must be true")), { status: 400, headers: { "content-type": "text/event-stream" } }));
  const r = await probeKey(BASE, "test-key", input);
  assert.equal(r.state, "error");
  assert.equal(r.summary.attempts[0].outcome, "stream");
  assert.equal(calls.length, 1);
});

test("a disabled chat route is classified as an endpoint mismatch", async (t) => {
  mock(t, () => json(errorBody("本站已停用 /v1/chat/completions 接口，请改用 /v1/responses（Responses API）"), 400));
  assert.equal(classifyResponse("responses", await httpRequest(BASE, {})).outcome, "endpoint");
});
