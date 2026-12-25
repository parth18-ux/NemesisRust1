// Evidence files of a case (docs/EVIDENCE_UPLOADS.md): their names, types and sizes, the messages for each refusal, and the calls.
import {api, ApiError} from "./api";
import {enc} from "./cases";

export type Citation = {page: number | null; line: number | null; quote: string; verification: string};
export type Extraction = {question?: string; extracted_at?: string; provider?: string; model?: string; limitations: string[];
  statements: {id: string; type: string; text: string; citations: Citation[]}[]};
export type Meta = {sha256: string; size: number; media_type: string; case_id: string | null; uploaded_by: string; uploaded_at: string; expires_at: string; extraction?: Extraction};

/** GET /v2/evidence/uploads?case_id=: `ai_extraction` when files may be sent to AI providers, `more` when the server cut the list, `unreadable` counts stored files that failed to decrypt. */
export type FileList = {configured: boolean; limit_bytes?: number; ai_extraction?: boolean; files: Meta[]; more?: boolean; unreadable?: number};

export const QUESTION_MAX = 2000;

/** A bigger file travels in parts of this size: Vercel caps request and response bodies at 4.5 MB. PART_MAX in evidence.rs. */
export const PART = 4 * 1024 * 1024;

const KINDS: Record<string, [string, string]> = {"application/pdf": ["PDF", "pdf"], "image/png": ["PNG", "png"], "image/jpeg": ["JPEG", "jpg"], "text/csv": ["CSV", "csv"], "text/plain": ["Text", "txt"]};
export const kindOf = (mediaType: string) => KINDS[mediaType]?.[0] ?? mediaType;
export const fileName = (f: {sha256: string; media_type: string}) => `evidence-${f.sha256.slice(0, 16)}.${KINDS[f.media_type]?.[1] ?? "bin"}`;
export const sizeText = (n: number) => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${+(n / 1024 / 1024).toFixed(1)} MB`);

/** The type to declare: the browser's own, but Windows calls a .csv application/vnd.ms-excel, which the server refuses as a mismatch. */
export const declaredType = (f: {name: string; type: string}) => (/\.csv$/i.test(f.name) ? "text/csv" : f.type || "application/octet-stream");

export const NOT_CONFIGURED = "Evidence uploads are not configured on this server. An administrator turns them on with RUSETECT_UPLOAD_DIR (or RUSETECT_UPLOAD_STORE=redis or r2) and RUSETECT_UPLOAD_KEY; see docs/EVIDENCE_UPLOADS.md.";

export const AI_OFF = "Files are not sent to AI providers here: this awaits the bank's legal and privacy approval. After that approval, an administrator enables it with RUSETECT_AI_EVIDENCE_UPLOADS=1; see docs/EVIDENCE_UPLOADS.md.";

/** What a refusal means. `off`: uploads are not set up here; `policy`: working as the bank configured it; else an error. */
export function evidenceError(e: unknown): {kind: "off" | "policy" | "gone" | "error"; text: string} {
  const err = (text: string) => ({kind: "error" as const, text});
  if (!(e instanceof ApiError)) return err(String((e as Error)?.message ?? e));
  switch (e.code) {
    case "evidence_not_configured": return {kind: "off", text: NOT_CONFIGURED};
    case "upload_key_missing": return {kind: "off", text: "Evidence storage is set up but its encryption key is missing or invalid, so the server refuses files. An administrator must set RUSETECT_UPLOAD_KEY; see docs/EVIDENCE_UPLOADS.md."};
    case "unsupported_type": return err("This file was refused: only PDF, PNG, JPEG and UTF-8 text or CSV files are accepted, judged by their content. Save a spreadsheet as \"CSV UTF-8\".");
    case "type_mismatch": return err("This file was refused: its content is not the type its name says.");
    case "part_missing": case "hash_mismatch": return err("The server did not receive the whole file as it is here, so nothing was attached. Upload it again.");
    case "ai_file_too_large": return {kind: "policy", text: "This file is too large to send to an AI provider. Nothing was sent."};
    case "not_configured": return {kind: "policy", text: "AI is not configured on this server, so nothing was extracted. An administrator must add a provider for the multimodal route."};
    case "ai_uploads_off": return {kind: "policy", text: `Nothing was sent. ${AI_OFF}`};
    case "pii_unredactable": return {kind: "policy", text: "PDFs and images are not sent to AI providers here: personal details in them cannot be redacted, and the bank has not allowed it. Nothing was sent. Text and CSV files are redacted first and can be used."};
    case "ai_route_capability": return {kind: "policy", text: "The AI model configured for this task cannot read PDFs and images. An administrator must choose a multimodal model that can."};
  }
  if (e.status === 413) return err(`This file is too large${e.limit ? `: this server accepts at most ${sizeText(e.limit)}` : " for this server"}.`);
  if (e.status === 403) return err(`Not allowed for this role: ${e.detail}.`);
  if (e.status === 404) return {kind: "gone", text: "This file has expired or was deleted. It is no longer stored on this server."};
  return err(e.explain);
}

const base = (sha: string) => `/v2/evidence/uploads/${enc(sha)}`;

/** Where the page shows how far a file is, in words. */
type Say = (text: string) => void;

const sha256 = async (b: Blob) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await b.arrayBuffer())), (x) => x.toString(16).padStart(2, "0")).join("");

/** In one request: small enough, or this page has no SHA-256 (plain http), where the server's own limit for one request decides. */
const whole = (size: number) => size <= PART || !crypto.subtle;

/**
 * Runs `step` for each part of a file, bytes `from` up to `to`, one after the other. A part the server could not be reached for or
 * could not store is tried once more, which is harmless, and then named in the error.
 */
async function eachPart<T>(size: number, [doing, done]: [string, string], say: Say, step: (from: number, to: number, n: number) => Promise<T>): Promise<T[]> {
  const out: T[] = [], count = Math.ceil(size / PART);
  for (let n = 1; n <= count; n++) {
    say(`${doing} part ${n} of ${count}…`);
    const go = () => step((n - 1) * PART, Math.min(n * PART, size), n);
    try {
      out.push(await go().catch((e) => { if (e instanceof ApiError && !e.code && (e.status === 0 || e.status >= 500)) return go(); throw e; }));
    } catch (e) {
      const r = evidenceError(e);
      if (r.kind !== "error") throw e;
      throw new Error(`Part ${n} of ${count} could not be ${done}. ${r.text}`);
    }
  }
  return out;
}

export async function uploadFile(f: File, caseId: string, say: Say = () => {}): Promise<Meta> {
  const type = declaredType(f);
  if (whole(f.size)) return api<Meta>(`/v2/evidence/uploads?case_id=${enc(caseId)}`, {method: "POST", body: f.slice(0, f.size, type)});
  const sha = await sha256(f);
  const parts = await eachPart(f.size, ["Uploading", "sent, so nothing was attached: try again"], say, (from, to, n) => api(`${base(sha)}/parts/${n}`, {method: "POST", body: f.slice(from, to)}));
  say("Putting the parts together…");
  return api<Meta>(`${base(sha)}/complete`, {method: "POST", body: {parts: parts.length, case_id: caseId, content_type: type}});
}
export const listFiles = (caseId: string) => api<FileList>(`/v2/evidence/uploads?case_id=${enc(caseId)}`);
export async function getContent(f: {sha256: string; size: number}, say: Say = () => {}): Promise<Blob> {
  const path = `${base(f.sha256)}/content`;
  if (whole(f.size)) return api<Blob>(path, {blob: true});
  const file = new Blob(await eachPart(f.size, ["Downloading", "downloaded, so nothing was saved: try again"], say, (from, to) => api<Blob>(path, {blob: true, range: [from, to - 1]})));
  if (await sha256(file) !== f.sha256) throw new Error("The downloaded parts are not the stored file (its SHA-256 differs), so nothing was saved. Try again.");
  return file;
}
export const deleteFile = (sha: string) => api(base(sha), {method: "DELETE"});
export const extract = (sha: string, question: string) => api<Extraction>(`/v2/ai/evidence/${enc(sha)}/extract`, {method: "POST", body: {question}});
