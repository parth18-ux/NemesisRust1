// AI settings helpers (section L): the status and config shapes of GET /api/v2/ai/status and /ai/config, and the PUT body.
import {api, ApiError} from "./api";

export const CAPS = ["stream", "structured", "tools", "forced_tool_choice", "image", "pdf", "citations"] as const;
export type Model = {provider: string; model: string; caps: Record<string, boolean>; context?: number; max_out?: number};
export type Status = {
  configured: boolean; providers: string[]; routes: Record<string, string[]>; errors: string[]; profiles: Record<string, string[]>; registry: Model[];
  config_rev?: number; health?: Record<string, {breaker: string; recent_failures: number}>; latency_ms?: Record<string, {p50: number; p95: number; calls: number}>;
  recent_calls?: number; recent_errors?: number; tokens_today?: {input: number; output: number; total: number; source: string};
  budget?: {daily_tokens: number | null; exhausted: boolean};
};
export type Config = {revision: number; routes: Record<string, string[]>; store: string; persisted: boolean; note: string | null};

export const getStatus = () => api<Status>("/v2/ai/status");
export const getConfig = () => api<Config>("/v2/ai/config");

/** "a:x, b:y" -> ["a:x", "b:y"]; blanks dropped. */
export const chainOf = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

/** PUT body: the revision being replaced and every profile that has a chain (a profile left out has no route). */
export function configBody(revision: number, draft: Record<string, string>) {
  const routes: Record<string, string[]> = {};
  for (const [p, s] of Object.entries(draft)) if (chainOf(s).length) routes[p] = chainOf(s);
  return {revision, routes};
}
export const putConfig = (revision: number, draft: Record<string, string>) => api<Config & {ledger?: {seq: number}}>("/v2/ai/config", {method: "PUT", body: configBody(revision, draft)});

/** What a failed save means for the supervisor. */
export function saveError(e: unknown): string {
  if (!(e instanceof ApiError)) return String((e as Error)?.message ?? e);
  if (e.kind === "demoRefused") return "Changing the AI configuration is turned off on the public demo, because the demo publishes its supervisor key. Nothing was changed.";
  if (e.kind === "conflict" && e.status === 409) return `Revision conflict: ${e.detail}. Another change landed first. Reload the configuration and apply your edit again.`;
  if (e.kind === "role") return "The AI configuration needs a supervisor key.";
  return e.explain;
}
