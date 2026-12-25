import type { Shape } from "./classify";
import { BROWSER_UA, claudeUserAgent, resolveUserAgent, SDK_UA } from "./user-agent";

// Claude Code-only groups can request this identity as a bounded fallback.
const CC_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";

export type UaMode = "default" | "claude" | "browser" | "sdk";

export interface ProbeRequestOpts {
  tokens: TokenRung;
  ua: UaMode;
  userAgent?: string;
  ccVersion: string;
  strict: boolean; // add the full Claude Code header/metadata set
}

export type TokenRung =
  | { param: "max_tokens"; value: number }
  | { param: "max_output_tokens"; value: number }
  | { param: "maxOutputTokens"; value: number }
  | { param: "none" };

// Output-limit fallbacks per shape, tried in order on a "param" rejection.
export const TOKEN_LADDER: Record<Shape, TokenRung[]> = {
  anthropic: [
    { param: "max_tokens", value: 1 },
    { param: "max_tokens", value: 16 },
  ],
  responses: [{ param: "max_output_tokens", value: 128 }, { param: "none" }],
  gemini: [
    { param: "maxOutputTokens", value: 1 },
    { param: "maxOutputTokens", value: 16 },
  ],
};

function randomHex(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Every generation probe requests SSE, including parameter and client retries.
export function buildProbeRequest(shape: Shape, base: string, key: string, model: string, o: ProbeRequestOpts): { url: string; init: RequestInit; path: string } {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "User-Agent": o.userAgent?.trim() || (o.ua === "claude" ? claudeUserAgent(o.ccVersion) : o.ua === "browser" ? BROWSER_UA : o.ua === "sdk" ? SDK_UA : resolveUserAgent()),
  };
  if (shape === "gemini") {
    const id = model.replace(/^models\//, "");
    const generationConfig = o.tokens.param === "maxOutputTokens" ? { maxOutputTokens: o.tokens.value } : {};
    headers["x-goog-api-key"] = key;
    const body = { contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig };
    const url = `${base}/v1beta/models/${id}:streamGenerateContent?alt=sse`;
    return { url, path: "/v1beta/models/…:streamGenerateContent", init: { method: "POST", headers, body: JSON.stringify(body) } };
  }

  headers.Authorization = `Bearer ${key}`;
  const path = shape === "anthropic" ? "/v1/messages" : "/v1/responses";
  const body: Record<string, unknown> = { model, stream: true };
  if (shape === "anthropic") {
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
    headers["x-app"] = "cli";
    body.messages = [{ role: "user", content: "hi" }];
    body.system = [{ type: "text", text: CC_SYSTEM }];
    if (o.strict) {
      headers["anthropic-beta"] = "claude-code-20250219";
      body.metadata = { user_id: `user_${randomHex(32)}_account__session_${crypto.randomUUID()}` };
    }
  } else {
    headers["openai-beta"] = "responses=experimental";
    headers.originator = "codex_cli_rs";
    headers.version = "0.180.0";
    body.input = [{ role: "user", content: [{ type: "input_text", text: "hi" }] }];
    body.reasoning = { effort: "medium" };
    body.store = false;
    body.prompt_cache_key = "monitoring-platform-codex-probe";
    body.include = ["reasoning.encrypted_content"];
  }
  if (o.tokens.param !== "none" && o.tokens.param !== "maxOutputTokens") body[o.tokens.param] = o.tokens.value;
  return { url: `${base}${path}`, path, init: { method: "POST", headers, body: JSON.stringify(body) } };
}
