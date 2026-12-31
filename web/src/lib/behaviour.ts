// Section D, Behavioural intelligence: the pure parts (typing capture, synthetic typing, request bodies, result views),
// ported from the old service/static/assets/js/behaviour.js. The components only call the API and draw what these return.
import {ApiError} from "./api";

export const PHRASE = "the quick brown fox jumps over the lazy dog then reads the paper";
/** Enrolment sessions the server wants before a profile is ready (the old page said "at least 3"). */
export const ENROL_NEEDED = 3;
export const MIN_PAIRS = 5;

export const words = (s: unknown) => String(s ?? "").replace(/_/g, " ");
export const DECISION_PILL: Record<string, string> = {allow: "p-ok", challenge: "p-warn", block: "p-bad", deny_otp_reverify: "p-bad"};
export const pillOf = (d: string) => DECISION_PILL[d] ?? "p-info";

/** The message under a failed call: a 422 is the user's input, anything else the client's own explanation. */
export const failText = (e: unknown) =>
  e instanceof ApiError ? (e.status === 422 ? `Refused as invalid input (${e.detail})` : e.explain) : String((e as Error)?.message ?? e);

// ---- keystroke timing (ms): key-down to key-down of consecutive letters, averaged per letter pair ("th"), and how long each
// letter key is held down, averaged per letter ("t")

export type KeyEvent = [key: string, down: number, up?: number];
const letter = (k: string) => /^[a-z]$/.test(k);
/** The letter pairs of a sample, without the hold times. */
export const pairCount = (d: Record<string, number>) => Object.keys(d).filter((k) => k.length === 2).length;

export function digraphsOf(events: KeyEvent[]): Record<string, number> {
  const acc: Record<string, number[]> = {};
  const add = (k: string, dt: number) => { if (dt > 20 && dt < 1500) (acc[k] ||= []).push(dt); };
  events.forEach(([b, down, up], i) => {
    if (!letter(b)) return;
    if (up !== undefined) add(b, up - down);
    if (i && letter(events[i - 1][0])) add(events[i - 1][0] + b, down - events[i - 1][1]);
  });
  return Object.fromEntries(Object.entries(acc).map(([k, v]) => [k, Math.round(v.reduce((x, y) => x + y, 0) / v.length)]));
}

/** The digraphs to send, or the message to show when too few letter pairs were captured. */
export function typedSample(events: KeyEvent[]): {digraphs: Record<string, number>} | {error: string} {
  const digraphs = digraphsOf(events), n = pairCount(digraphs);
  return n < MIN_PAIRS ? {error: `Type the sentence first: ${n} letter pairs captured, at least ${MIN_PAIRS} are needed.`} : {digraphs};
}

/** Synthetic typing: a fixed per-pair rhythm for the "owner", jittered per session; an impostor types at another rhythm. */
export function synthetic(kind: "owner" | "impostor", seed: number): Record<string, number> {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const out: Record<string, number> = {}, w = PHRASE.replace(/ /g, "");
  for (let i = 1; i < w.length; i++) {
    const k = w[i - 1] + w[i];
    const base = 90 + ((k.charCodeAt(0) * 31 + k.charCodeAt(1) * 17) % 120);
    out[k] = Math.round(kind === "owner" ? base * (0.92 + 0.16 * rnd()) : (330 - base) * (1.3 + 0.6 * rnd()));
  }
  return out;
}

/** The letter pairs of the sentence, in the order they are typed; pairs across a space come only from the synthetic samples. */
export const PAIRS = (() => { const w = PHRASE.replace(/ /g, ""); return [...new Set(Array.from({length: w.length - 1}, (_, i) => w.slice(i, i + 2)))]; })();
export type Sample = Record<string, number>;
export type Rhythm = {pairs: string[]; band: Array<{lo: number; hi: number} | null>; lines: Array<Array<number | null>>; max: number; inside: Array<[number, number]>};
/** What the browser measured, for the drawing: the enrolled range of each letter pair, and each sample against it. No verdict: that is the server's. */
export function rhythm(enrolled: Sample[], samples: Sample[]): Rhythm | null {
  const pairs = PAIRS.filter((p) => [...enrolled, ...samples].some((s) => s[p] !== undefined));
  if (!pairs.length) return null;
  const band = pairs.map((p) => { const v = enrolled.map((s) => s[p]).filter((x) => x !== undefined); return v.length ? {lo: Math.min(...v), hi: Math.max(...v)} : null; });
  const lines = samples.map((s) => pairs.map((p) => s[p] ?? null));
  const inside = lines.map((l): [number, number] => { const both = l.flatMap((v, i) => (v !== null && band[i] ? [v >= band[i]!.lo && v <= band[i]!.hi] : [])); return [both.filter(Boolean).length, both.length]; });
  return {pairs, band, lines, inside, max: Math.max(...band.flatMap((x) => (x ? [x.hi] : [])), ...lines.flatMap((l) => l.filter((v): v is number => v !== null)))};
}

export type TypingResult = {ready?: boolean; anomaly?: boolean; score?: number | null; method?: string; threshold?: unknown; median_z?: unknown; pairs?: unknown; note?: string};
export type TypingKind = "anomaly" | "match" | "not_ready";
export const typingKind = (r: TypingResult): TypingKind => (r.anomaly ? "anomaly" : r.ready ? "match" : "not_ready");
export const na = (v: unknown) => (v === null || v === undefined ? "n/a" : String(v));
export const score3 = (v: unknown) => (typeof v === "number" ? v.toFixed(3) : "n/a");

export const enrolStatus = (account: string, r: {sessions: number; ready: boolean}) =>
  `${r.sessions} enrolment session(s) stored for ${account}; profile ${r.ready ? "ready" : `needs at least ${ENROL_NEEDED}`}.`;

// ---- account-takeover check

export type Preset = {device_id: string; sim: string; amount: string; call: boolean; share: boolean; submit: string; events: string};
export const PRESETS: Record<string, Preset> = {
  owner: {device_id: "phone-a", sim: "", amount: "640", call: false, share: false, submit: "20", events: "30"},
  swap: {device_id: "attacker-phone", sim: "1", amount: "60000", call: false, share: false, submit: "2", events: "2"},
  coached: {device_id: "phone-a", sim: "", amount: "45000", call: true, share: true, submit: "25", events: "40"},
};
export const PRESET_LABELS: Array<[string, string]> = [["owner", "Owner, usual phone"], ["swap", "New phone after SIM swap"], ["coached", "On a call, screen shared"]];

export type TakeoverForm = Preset;
const blank = (s: string) => s.trim() === "";
const num0 = (s: string) => !blank(s) && Number(s) >= 0;

/** The first problem with the account-takeover form, else null. */
export function takeoverProblem(f: TakeoverForm): string | null {
  const bad = ([["amount", "Amount"], ["submit", "Seconds to submit"], ["events", "Input events"]] as const).find(([k]) => !num0(f[k]));
  if (bad) return `${bad[1]} must be a number of 0 or more.`;
  return !blank(f.sim) && !num0(f.sim) ? "SIM change hours must be a number of 0 or more." : null;
}

/** `ts` is epoch seconds; each demo attempt is an hour after the last, so the account builds a history. */
export function takeoverBody(user: string, ts: number, f: TakeoverForm) {
  return {
    user_id: user, ts,
    device: {device_id: f.device_id.trim(), platform: "android", sim_change_hours: blank(f.sim) ? null : Number(f.sim), screen_share_active: f.share},
    network: {ip: "49.229.31.106", city: "Mumbai", lat: 19.07, lon: 72.87},
    behaviour: {time_to_submit_s: Number(f.submit), input_events: Number(f.events), unknown_call_active: f.call},
    transaction: {amount: Number(f.amount), payee_id: "demo-payee"},
  };
}

/** The reasons list and the family contributions as the page shows them. */
export const familyLine = (fc: Record<string, unknown> | undefined) => Object.entries(fc ?? {}).map(([k, v]) => `${k} ${v}`).join(" · ");

// ---- identity check

export function identityBody(f: {dev: string; enrolled: string; sim: string}) {
  return {device_hash: f.dev.trim() || null, enrolled_device_hashes: f.enrolled.split(",").map((x) => x.trim()).filter(Boolean),
    sim_swap_hours: blank(f.sim) ? null : Number(f.sim)};
}

// ---- duress: what the customer's screen shows and what the server records

/** The customer-facing line. A duress PIN looks exactly like a normal one: both say the payment succeeded. */
export const CUSTOMER_LINE = "Payment successful";
export type ConfirmResult = {result: string; shown_to_customer?: string; funds?: string; trusted_contacts_alerted?: number; fraud_desk?: string};
export function customerView(r: ConfirmResult): string {
  if (r.result === "ok" || r.result === "duress") return r.shown_to_customer ?? CUSTOMER_LINE;
  return {not_registered: "Register the account's PINs first.", wrong_pin: "That PIN is not right.", locked: "Too many wrong PINs: this account is locked."}[r.result] ?? words(r.result);
}
/** Rows of the demo operator's record, only for a duress match: the server's own account of what happened. */
export const duressRecord = (r: ConfirmResult): Array<[string, string]> =>
  r.result === "duress" ? [["Funds", String(r.funds)], ["Trusted contacts alerted", String(r.trusted_contacts_alerted)], ["Fraud desk", String(r.fraud_desk)]] : [];

// ---- onboarding (Feedzai BAF schema); the form edits a few fields of a full sample application

export type Application = Record<string, unknown>;
export type OnboardForm = {age: string; income: string; similarity: string; credit: string; os: string; freeEmail: boolean; mobileValid: boolean; homeValid: boolean};
export const OS_VALUES = ["linux", "windows", "macintosh", "x11", "other"];

export const formOf = (a: Application): OnboardForm => ({
  age: String(a.customer_age ?? ""), income: String(a.income ?? ""), similarity: String(a.name_email_similarity ?? ""), credit: String(a.credit_risk_score ?? ""),
  os: String(a.device_os ?? "other"), freeEmail: a.email_is_free === 1, mobileValid: a.phone_mobile_valid === 1, homeValid: a.phone_home_valid === 1,
});

export function onboardProblem(f: OnboardForm): string | null {
  if (!/^\d+$/.test(f.age.trim())) return "Customer age must be a whole number.";
  for (const [k, label] of [["income", "Income band"], ["similarity", "Name and email similarity"], ["credit", "Credit risk score"]] as const) {
    if (blank(f[k]) || !Number.isFinite(Number(f[k]))) return `${label} must be a number.`;
  }
  return null;
}

/** The sample application with the form's fields on top; every other field stays as the sample has it. */
export const onboardBody = (base: Application, f: OnboardForm): Application => ({
  ...base, customer_age: Number(f.age), income: Number(f.income), name_email_similarity: Number(f.similarity), credit_risk_score: Number(f.credit),
  device_os: f.os, email_is_free: f.freeEmail ? 1 : 0, phone_mobile_valid: f.mobileValid ? 1 : 0, phone_home_valid: f.homeValid ? 1 : 0,
});

// ---- session signals on stored alerts

export type SessionRow = {id: string; payer: string; points: unknown; cues: string[]; coercion: unknown; identity: string | null; decision: string; forced: boolean};
/** Alerts that carry session signals (newest first as the server lists them), at most `limit`; `total` counts all of them. */
export function sessionRows(alerts: Array<Record<string, any>>, limit = 25): {rows: SessionRow[]; total: number} {
  const withSignals = alerts.filter((a) => a.assessed?.context?.session_detail);
  return {
    total: withSignals.length,
    rows: withSignals.slice(0, limit).map((a) => {
      const d = a.assessed.context.session_detail;
      return {id: a.alert_id, payer: `${a.payment?.from_bank}:${a.payment?.from_account}`, points: d.points, cues: d.cues || [], coercion: d.coercion_index ?? "n/a",
        identity: d.identity ? d.identity.decision : null, decision: a.assessed.final_decision ?? "n/a", forced: !!d.force_verify};
    }),
  };
}
