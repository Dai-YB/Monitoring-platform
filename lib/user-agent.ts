// Codex CLI stable release: https://github.com/openai/codex/releases/tag/rust-v0.174.0
// Format matches codex-rs/login/src/auth/default_client.rs at that tag.
export const DEFAULT_USER_AGENT = "codex_cli_rs/0.174.0 (Windows 10.0.26200; x86_64) WindowsTerminal";
export const DEFAULT_CC_VERSION = "2.1.0";
export const claudeUserAgent = (version = DEFAULT_CC_VERSION) => `claude-cli/${version} (external, cli)`;
export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
export const SDK_UA = "OpenAI/Python 1.82.0";
export const MAX_USER_AGENT_LENGTH = 512;

export function userAgentError(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string") return "User-Agent 必须是字符串";
  if (value.length > MAX_USER_AGENT_LENGTH) return `User-Agent 不能超过 ${MAX_USER_AGENT_LENGTH} 个字符`;
  // UA is an ASCII header; reject controls (including CR/LF) before trimming.
  if (/[^\x20-\x7e]/.test(value)) return "User-Agent 只能包含可打印的 ASCII 字符，不能包含换行";
  return null;
}

export function resolveUserAgent(value?: string): string {
  return value?.trim() || DEFAULT_USER_AGENT;
}

export function isCodexUserAgent(value?: string): boolean {
  return /^codex_cli_rs\//i.test(resolveUserAgent(value));
}

export function withUserAgent(headers?: HeadersInit): Headers {
  const result = new Headers(headers);
  if (!result.get("User-Agent")?.trim()) result.set("User-Agent", DEFAULT_USER_AGENT);
  return result;
}
