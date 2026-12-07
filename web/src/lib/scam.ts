// Scam intelligence (section C): data mapping, kept apart from the components so Vitest can check it. Ported from
// the old service/static/assets/js/scam.js (removed). Every number shown comes from an API response or a results file.

export const BAND_PILL: Record<string, string> = {high: "p-bad", caution: "p-warn", safe: "p-ok"};
/** The two reasons lure_fusion.rs adds to a payment it raised (crates/rusetect/src/lure_fusion.rs). */
export const LURE_FEATURES = ["Payer received a scam-like message", "Payee named in a scam message"];
export const CHANNELS = ["sms", "whatsapp", "email", "call"];
export const REGISTRIES = ["mule_account", "fraud_device", "sim_swap_takeover"];
/** Example inputs for the demonstration buttons (inputs only: the model decides what is risky in them). */
export const SAMPLES = {
  scam: "This is CBI cyber cell. You are under digital arrest for money laundering. Stay on the video call and transfer Rs 50,000 to the safe account kyc.help@okaxis immediately. Do not tell anyone.",
  benign: "Hi, the plumber is coming at 4 tomorrow. Can you leave the side gate open? See you at dinner.",
};

export const words = (s: unknown) => String(s ?? "").replace(/_/g, " ");
export const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v.toLocaleString("en-US") : "n/a");
export const fixed = (v: unknown, d = 3) => (typeof v === "number" ? v.toFixed(d) : "n/a");
export const pct = (v: unknown, d = 1) => (typeof v === "number" ? `${(v * 100).toFixed(d)}%` : "n/a");

export type Seg = {text: string; mark: boolean};
/** The text cut into segments, each model key phrase marked where it occurs literally (case-insensitive, whole words). */
export function highlight(text: string, phrases: string[] = []): {segs: Seg[]; found: Set<string>} {
  const spans: Array<[number, number]> = [], found = new Set<string>();
  for (const p of phrases) {
    const parts = p.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    const rx = new RegExp(`(?<![\\p{L}\\p{N}])${parts.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+")}(?![\\p{L}\\p{N}])`, "giu");
    for (const m of text.matchAll(rx)) { spans.push([m.index!, m.index! + m[0].length]); found.add(p); }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const segs: Seg[] = [];
  let at = 0;
  for (const [s, e] of spans) {
    if (s < at) continue; // overlapping phrase: the first one wins
    if (s > at) segs.push({text: text.slice(at, s), mark: false});
    segs.push({text: text.slice(s, e), mark: true});
    at = e;
  }
  if (at < text.length) segs.push({text: text.slice(at), mark: false});
  return {segs, found};
}

export type Sent = {text: string; channel: string; bank: string; account: string};
/** The POST /v2/message body, or the reason it cannot be sent (the same checks the old page made before calling). */
export function messageBody(s: Sent): {body: Record<string, string>} | {error: string} {
  if (!s.text.trim()) return {error: "Enter a message to check: the text is empty."};
  if (s.account && !s.bank) return {error: "Give the payer's bank as well: the backend links a message to a payer by bank and account."};
  return {body: {text: s.text, channel: s.channel, ...(s.account ? {account: s.account, bank: s.bank} : {})}};
}

/** GET /v2/messages with the history filters. */
export const historyPath = (q: string, band: string) => "/v2/messages?" + new URLSearchParams({limit: "50", ...(q.trim() ? {q: q.trim()} : {}), ...(band ? {band} : {})});

type LureAlert = {assessed?: {payment?: {reasons?: Array<{feature: string}>}}};
/** The alerts whose payment the lure memory raised, each with its lure reasons. */
export const lureRows = <A extends LureAlert>(alerts: A[]) =>
  alerts.map((a) => [a, (a.assessed?.payment?.reasons || []).filter((r) => LURE_FEATURES.includes(r.feature))] as const).filter(([, r]) => r.length);

/** The model card's served-decision rows (India, UCI) with precision and recall at caution+ and at high. */
export function cardRows(card: {served_decision?: Record<string, any>}) {
  const sd = card.served_decision ?? {};
  return (["india", "uci"] as const).filter((k) => sd[k]).map((k) => ({
    set: k, cautionPrecision: sd[k].caution_or_high?.precision, cautionRecall: sd[k].caution_or_high?.recall,
    highPrecision: sd[k].high?.precision, highRecall: sd[k].high?.recall,
  }));
}

/** The first `n` ledger entries from the newest, with how many were left out. */
export const newest = <T>(entries: T[], n: number) => ({shown: entries.slice(-n).reverse(), hidden: Math.max(0, entries.length - n)});

export const short = (s: unknown, n = 12) => (typeof s === "string" && s.length > n ? s.slice(0, n) + "…" : String(s ?? "n/a"));
