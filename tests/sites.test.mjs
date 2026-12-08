import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { onRequestPost, onRequestGet } from "../functions/api/sites/index.ts";
import { onRequestPut } from "../functions/api/sites/[id].ts";
import { ensureSchema } from "../lib/schema.ts";

const ddl = readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
const input = { name: "Test site", base_url: "https://relay.test", kind: "newapi", note: "", newapi_user_id: "" };
const custom = "My-Client/3.0 (Windows; x86_64)";

// Exercise actual SQLite SQL while exposing the small D1 interface used by routes.
function database(t, legacy = false) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(legacy ? ddl.replace(/^.*user_agent.*\r?\n/m, "") : ddl);
  const env = {
    DB: {
      prepare(sql) {
        let values = [];
        const execute = (method) => {
          const args = [];
          const query = sql.replace(/\?(\d+)/g, (_, index) => { args.push(values[Number(index) - 1]); return "?"; });
          return sqlite.prepare(query)[method](...args);
        };
        return {
          bind(...args) { values = args; return this; },
          async run() { const r = execute("run"); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } }; },
          async all() { return { results: execute("all") }; },
          async first() { return execute("get") ?? null; },
        };
      },
      async batch(statements) { return Promise.all(statements.map((s) => s.run())); },
    },
  };
  return { sqlite, env };
}

const request = (body, method = "POST") => new Request("https://monitor.test/api/sites", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function create(env, extra = {}) {
  const res = await onRequestPost({ env, request: request({ ...input, ...extra }) });
  assert.equal(res.status, 200);
  return (await res.json()).data.id;
}

function seedStatus(sqlite, siteId) {
  sqlite.prepare("INSERT INTO api_keys (site_id, api_key, created_at, updated_at, auto_claimed_at) VALUES (?, 'test-key', 1, 1, 123)").run(siteId);
  const keyId = Number(sqlite.prepare("SELECT id FROM api_keys WHERE site_id=?").get(siteId).id);
  sqlite.prepare("INSERT INTO key_status (key_id, state, tested_at) VALUES (?, 'ok', 123)").run(keyId);
  sqlite.prepare("INSERT INTO site_status (site_id, balance_usd) VALUES (?, 5)").run(siteId);
  return keyId;
}

function counts(sqlite) {
  return ["key_status", "site_status"].map((name) => sqlite.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n);
}

test("old databases receive user_agent automatically, preserving existing sites", async (t) => {
  const { sqlite, env } = database(t, true);
  sqlite.exec("INSERT INTO sites (name, base_url, created_at, updated_at) VALUES ('Existing', 'https://relay.test', 1, 1)");
  assert.ok(!sqlite.prepare("PRAGMA table_info(sites)").all().some((r) => r.name === "user_agent"));
  await ensureSchema(env);
  await ensureSchema(env);
  assert.equal(sqlite.prepare("SELECT user_agent FROM sites").get().user_agent, "");
  assert.equal(sqlite.prepare("SELECT name FROM sites").get().name, "Existing");
});

test("new sites default to empty UA and custom UA round-trips through public API", async (t) => {
  const { sqlite, env } = database(t);
  const defaultId = await create(env);
  const customId = await create(env, { user_agent: `  ${custom}  ` });
  assert.equal(sqlite.prepare("SELECT user_agent FROM sites WHERE id=?").get(defaultId).user_agent, "");
  const res = await onRequestGet({ env });
  const sites = (await res.json()).data;
  assert.equal(sites.find((s) => s.id === customId).user_agent, custom);
  assert.equal(sites.find((s) => s.id === defaultId).user_agent, "");
});

test("omitted or unchanged UA preserves saved configuration and cached results", async (t) => {
  const { sqlite, env } = database(t);
  const id = await create(env, { user_agent: custom });
  seedStatus(sqlite, id);
  for (const extra of [{}, { user_agent: ` ${custom} ` }]) {
    const res = await onRequestPut({ env, params: { id: String(id) }, request: request({ ...input, ...extra }, "PUT") });
    assert.equal(res.status, 200);
    assert.equal(sqlite.prepare("SELECT user_agent FROM sites WHERE id=?").get(id).user_agent, custom);
    assert.deepEqual(counts(sqlite), [1, 1]);
  }
});

for (const user_agent of ["Another-Client/1.0", ""]) {
  test(`UA change to ${user_agent || "default"} clears only that site's cached status and daily claim`, async (t) => {
    const { sqlite, env } = database(t);
    const id = await create(env, { user_agent: custom });
    const otherId = await create(env, { name: "Other" });
    const keyId = seedStatus(sqlite, id);
    const otherKey = seedStatus(sqlite, otherId);
    const res = await onRequestPut({ env, params: { id: String(id) }, request: request({ ...input, user_agent }, "PUT") });
    assert.equal(res.status, 200);
    assert.equal(sqlite.prepare("SELECT user_agent FROM sites WHERE id=?").get(id).user_agent, user_agent);
    assert.deepEqual(counts(sqlite), [1, 1]);
    assert.equal(sqlite.prepare("SELECT auto_claimed_at FROM api_keys WHERE id=?").get(keyId).auto_claimed_at, null);
    assert.equal(sqlite.prepare("SELECT auto_claimed_at FROM api_keys WHERE id=?").get(otherKey).auto_claimed_at, 123);
    assert.equal(sqlite.prepare("SELECT state FROM key_status WHERE key_id=?").get(otherKey).state, "ok");
  });
}

test("invalid UA values are rejected by create and update without changing saved data", async (t) => {
  const { sqlite, env } = database(t);
  const id = await create(env, { user_agent: custom });
  seedStatus(sqlite, id);
  for (const user_agent of [null, 123, {}, "x\r\nHeader: value", "\tx", "中文", "x".repeat(513)]) {
    const body = { ...input, user_agent };
    assert.equal((await onRequestPost({ env, request: request(body) })).status, 400);
    assert.equal((await onRequestPut({ env, params: { id: String(id) }, request: request(body, "PUT") })).status, 400);
  }
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sites").get().n, 1);
  assert.equal(sqlite.prepare("SELECT user_agent FROM sites WHERE id=?").get(id).user_agent, custom);
  assert.deepEqual(counts(sqlite), [1, 1]);
});
