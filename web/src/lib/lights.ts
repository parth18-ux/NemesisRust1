// The four-state status lights of the instance, from GET /api/health. A light never stands alone: each has its text beside it.
import type {Health} from "./session";

/** ok: healthy; warn: works, but degraded; bad: unavailable; off: not configured, so nothing to judge. */
export type Light = {state: "ok" | "warn" | "bad" | "off"; text: string; why: string};

export function lights(h: Health): Record<"ready" | "store" | "signing" | "drift", Light> {
  const kind = h.store?.kind, drift = h.drift;
  return {
    ready: h.ready ? {state: "ok", text: "ready", why: "The payment engine is loaded and answers"} : {state: "bad", text: "not ready", why: "The payment engine or its store is not available"},
    store: !kind ? {state: "off", text: "store: n/a", why: "The server names no store"}
      : h.store?.reachable === false ? {state: "bad", text: `store: ${kind}, unreachable`, why: "The store does not answer, so decisions are not saved"}
      : h.durable ? {state: "ok", text: `store: ${kind}`, why: "Decisions are stored durably"}
      : {state: "warn", text: `store: ${kind}, not durable`, why: "Decisions are lost when the server restarts"},
    signing: !h.signing?.key_id ? {state: "off", text: "key n/a", why: "No evidence signing key"}
      : h.signing.ephemeral ? {state: "warn", text: `key ${h.signing.key_id} (ephemeral)`, why: "The evidence signing key was made at start-up and is lost on restart"}
      : {state: "ok", text: `key ${h.signing.key_id}`, why: "Evidence signing key"},
    drift: !drift ? {state: "off", text: "drift: n/a", why: "The server reports no drift status"}
      : {state: drift === "ok" ? "ok" : drift === "alert" || drift === "unavailable" ? "bad" : "warn", text: `drift: ${drift}`, why: "Recent payments against the validation profile. Drift never changes a decision"},
  };
}
