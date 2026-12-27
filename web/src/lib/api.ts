// API client, ported from service/static/assets/js/api.js: JSON in and out, the analyst key the user chose (kept for this tab
// only, in sessionStorage), and a fresh X-Nonce on every write. No key is written in this file: demo keys come from the server.

const KEY_SLOT = "rt-analyst-key";

/** Stable error codes the server sends in `detail.code`. */
export const STALE_ALERT_VERSION = "stale_alert_version";
export const DEMO_ROUTE_REFUSED = "demo_route_refused";
export const DEMO_INGRESS_REFUSED = "demo_mode_ingress_refused";

export type ErrorKind = "network" | "auth" | "demoRefused" | "policy" | "role" | "stale" | "replay" | "conflict" | "tooLarge" | "invalid" | "rateLimited" | "unavailable" | "other";

export const sizeText = (n: number) => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${+(n / 1024 / 1024).toFixed(1)} MB`);

export class ApiError extends Error {
  /** HTTP status, or 0 when the server could not be reached. */
  readonly status: number;
  /** A readable message. */
  readonly detail: string;
  /** `detail.code` when the server sent one. */
  readonly code: string | null;
  /** The alert's current version, on a 409 stale_alert_version. */
  readonly version: number | null;
  /** The size limit in bytes, on a 413 upload_too_large. */
  readonly limit: number | null;
  /** Seconds to wait, when the server sent Retry-After. */
  readonly retryAfter: number | null;

  constructor(status: number, detail: string, {code = null, version = null, limit = null, retryAfter = null}: {code?: string | null; version?: number | null; limit?: number | null; retryAfter?: number | null} = {}) {
    super(detail);
    this.status = status;
    this.detail = detail;
    this.code = code;
    this.version = version;
    this.limit = limit;
    this.retryAfter = retryAfter;
  }

  get kind(): ErrorKind {
    if (this.status === 0) return "network";
    if (this.status === 401) return "auth";
    // a role refusal carries a sentence only; a refusal with a code is a rule of this server, whatever the role
    if (this.status === 403) return this.code === DEMO_ROUTE_REFUSED ? "demoRefused" : this.code ? "policy" : "role";
    if (this.status === 409) return this.code === STALE_ALERT_VERSION ? "stale" : /^X-Nonce/.test(this.detail) ? "replay" : "conflict";
    if (this.status === 413) return "tooLarge";
    if (this.status === 422) return "invalid";
    if (this.status === 429) return "rateLimited";
    if (this.status === 503) return "unavailable";
    return "other";
  }

  /** What happened and what to do about it, then the technical reason: the status, the code and the server's own words. */
  get explain(): string {
    const why = `(server: ${this.status}${this.code ? ` ${this.code}` : ""}, ${this.detail})`;
    const wait = this.retryAfter ? `Wait ${this.retryAfter} seconds` : "Wait a few seconds";
    const m: Record<ErrorKind, string> = {
      network: `The server could not be reached (${this.detail}).`,
      auth: `Sign-in needed: choose an analyst key ${why}.`,
      demoRefused: `This runs only on the public demo ${why}.`,
      policy: this.code === DEMO_INGRESS_REFUSED ? `This demo server does not take in real payment data; another key does not change that ${why}.`
        : `A rule of this server refuses this action ${why}.`,
      role: `Not allowed for this role ${why}. Triage and case work need an analyst or supervisor key.`,
      stale: `Another analyst changed this alert (now at version ${this.version}). Reload it and decide again ${why}.`,
      replay: `This request was already sent once, so it was not repeated. Check whether the first one was recorded, then try again ${why}.`,
      conflict: `This no longer fits the current state of the record. Reload it and check before trying again ${why}.`,
      tooLarge: `This is larger than the server accepts${this.limit ? `: at most ${sizeText(this.limit)}` : ""} ${why}.`,
      invalid: `The request was not valid: ${this.detail} (server: 422).`,
      rateLimited: `Too many requests. ${wait} and try again ${why}.`,
      unavailable: `The server cannot do this right now. ${wait} and try again; if it goes on, tell the administrator ${why}.`,
      other: `Request failed with ${this.status} ${why}.`,
    };
    return m[this.kind];
  }
}

export type ErrorHandlers<T> = Partial<Record<ErrorKind, (e: ApiError) => T>>;

/** Calls the handler named after the error's kind, else `other`, else rethrows. A non-ApiError is always rethrown. */
export function onError<T>(e: unknown, handlers: ErrorHandlers<T>): T {
  if (!(e instanceof ApiError)) throw e;
  const h = handlers[e.kind] ?? handlers.other;
  if (!h) throw e;
  return h(e);
}

export function getKey(): string {
  try { return sessionStorage.getItem(KEY_SLOT) || ""; } catch { return ""; }
}
export function setKey(k: string): void {
  try { sessionStorage.setItem(KEY_SLOT, k || ""); } catch { /* storage blocked */ }
}

// randomUUID exists only in secure contexts; plain http on a LAN address falls back to 16 random bytes
export const nonce = () => (crypto.randomUUID ? crypto.randomUUID()
  : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""));

/**
 * `path` is below /api, e.g. "/health". A Blob `body` (a file) is sent as it is, under its own type; any other body as JSON.
 * With `blob` the answer comes back as a Blob (a download) instead of parsed JSON; errors read the same either way.
 * `range` asks for these bytes of it, both ends included.
 */
export async function api<T = any>(path: string, {method = "GET", body, blob = false, range}: {method?: string; body?: unknown; blob?: boolean; range?: [number, number]} = {}): Promise<T> {
  const headers: Record<string, string> = {accept: "application/json"};
  const key = getKey();
  if (key) headers["X-Analyst-Key"] = key;
  if (range) headers.Range = `bytes=${range[0]}-${range[1]}`;
  if (method !== "GET") {
    headers["X-Nonce"] = nonce();
    if (body !== undefined) headers["content-type"] = body instanceof Blob ? body.type || "application/octet-stream" : "application/json";
  }
  let r: Response;
  try {
    r = await fetch("/api" + path, {method, headers, body: body === undefined || body instanceof Blob ? body : JSON.stringify(body), credentials: "same-origin"});
  } catch (e) {
    throw new ApiError(0, (e instanceof Error && e.message) || "network error");
  }
  if (blob && r.ok) return await r.blob() as T;
  const text = await r.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!r.ok) {
    const d = data && typeof data === "object" ? data.detail : data;
    // a validation error is a list of {loc, msg}: show the messages, not the JSON
    const list = Array.isArray(d) && d.every((x) => x && typeof x.msg === "string")
      ? d.map((x: {msg: string}) => x.msg.replace(/^Value error, /, "")).join("; ") : null;
    const coded = d && typeof d === "object" && !Array.isArray(d) ? d : null;
    const msg = list ?? (typeof d === "string" ? d : coded?.message ?? coded?.detail ?? coded?.code ?? JSON.stringify(d ?? r.statusText));
    // the AI routes answer {code, detail} or {ai: "not_configured"} at the top level, not under `detail`; uploads {evidence: "not_configured"}
    const top = data && typeof data === "object" ? (typeof data.code === "string" ? data.code : typeof data.ai === "string" ? data.ai
      : typeof data.evidence === "string" ? `evidence_${data.evidence}` : null) : null;
    throw new ApiError(r.status, msg, {code: coded?.code ?? top, version: coded?.version ?? null, limit: coded?.limit_bytes ?? null,
      retryAfter: Number(r.headers.get("retry-after")) || null});
  }
  return data as T;
}

/** Paged lists: the field holding the rows and the cursor parameter that `next` fills. */
const PAGING: Record<string, [string, "offset" | "before"]> = {"/v2/alerts": ["alerts", "offset"], "/v2/audit": ["entries", "before"]};

function paging(path: string) {
  const base = path.split("?")[0];
  const p = PAGING[base];
  if (!p) throw new Error(`${base} is not a paged list`);
  return p;
}

/**
 * Each page of GET /v2/alerts (by `offset`) or GET /v2/audit (by `before`), following `next` until it is null. The generator is
 * lazy: a caller that wants one page at a time ("Load more") just awaits `next()` again. `meta` sees each whole answer
 * (total, assignees, ...) before its rows are yielded.
 */
export async function* pages<T = any>(path: string, meta?: (page: any) => void): AsyncGenerator<T[]> {
  const [items, cursor] = paging(path);
  const sep = path.includes("?") ? "&" : "?";
  let p = await api(path);
  meta?.(p);
  yield p[items];
  while (p.next != null) {
    p = await api(`${path}${sep}${cursor}=${encodeURIComponent(p.next)}`);
    meta?.(p);
    yield p[items];
  }
}

/**
 * Every row of a paged list. Audit pages walk back in time, so they are joined oldest first; alert pages can repeat a row
 * when alerts arrive during paging, so alerts are kept once by `alert_id`.
 */
export async function all<T extends Record<string, any> = any>(path: string): Promise<T[]> {
  const [, cursor] = paging(path);
  let rows: T[] = [];
  for await (const page of pages<T>(path)) rows = cursor === "before" ? page.concat(rows) : rows.concat(page);
  if (cursor === "before") return rows;
  const seen = new Set();
  return rows.filter((r) => !seen.has(r.alert_id) && seen.add(r.alert_id));
}

/**
 * Records a review decision. `version` is the alert version the analyst decided on (the length of its `actions`); it is
 * always sent, so a concurrent decision gives 409 stale_alert_version instead of last-write-wins.
 */
export function review(id: string, action: string, note: string, version: number) {
  if (!Number.isInteger(version) || version < 0) throw new TypeError("review needs the alert version (a whole number)");
  return api(`/v2/alerts/${encodeURIComponent(id)}/review`, {method: "POST", body: {action, note, expected_version: version}});
}

type LedgerEntry = {hash?: string; type?: string; voids?: string[]; reason?: string};

/** Ledger entry hash -> void reason, for every entry an `alert_action_void` entry voided. By hash: entries of several server processes can share a seq. */
export const voidReasons = (entries: LedgerEntry[]) =>
  new Map(entries.flatMap((e) => (e.type === "alert_action_void" ? e.voids || [] : []).map((h) => [h, e.reason] as const)));

/** The warning to show when a block went out but its published record was not saved on the alert, else null. */
export const publishWarning = (alert: {warning?: string} | null | undefined) => alert?.warning === "published_record_not_saved"
  ? "The block was recorded and published, but its published record wasn't saved on the alert. Do not decide again."
  : null;
