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

const KINDS: Record<string, [string, string]> = {"application/pdf": ["PDF", "pdf"], "image/png": ["PNG", "png"], "image/jpeg": ["JPEG", "jpg"], "text/csv": ["CSV", "csv"], "text/plain": ["Text", "txt"]};
export const kindOf = (mediaType: string) => KINDS[mediaType]?.[0] ?? mediaType;
export const fileName = (f: {sha256: string; media_type: string}) => `evidence-${f.sha256.slice(0, 16)}.${KINDS[f.media_type]?.[1] ?? "bin"}`;
export const sizeText = (n: number) => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${+(n / 1024 / 1024).toFixed(1)} MB`);

/** The type to declare: the browser's own, but Windows calls a .csv application/vnd.ms-excel, which the server refuses as a mismatch. */
export const declaredType = (f: {name: string; type: string}) => (/\.csv$/i.test(f.name) ? "text/csv" : f.type || "application/octet-stream");

export const NOT_CONFIGURED = "Evidence uploads are not configured on this server. An administrator turns them on with RUSETECT_UPLOAD_DIR (or RUSETECT_UPLOAD_STORE=redis) and RUSETECT_UPLOAD_KEY; see docs/EVIDENCE_UPLOADS.md.";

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
export const uploadFile = (f: File, caseId: string) =>
  api<Meta>(`/v2/evidence/uploads?case_id=${enc(caseId)}`, {method: "POST", body: f.slice(0, f.size, declaredType(f))});
export const listFiles = (caseId: string) => api<FileList>(`/v2/evidence/uploads?case_id=${enc(caseId)}`);
export const getContent = (sha: string) => api<Blob>(`${base(sha)}/content`, {blob: true});
export const deleteFile = (sha: string) => api(base(sha), {method: "DELETE"});
export const extract = (sha: string, question: string) => api<Extraction>(`/v2/ai/evidence/${enc(sha)}/extract`, {method: "POST", body: {question}});
