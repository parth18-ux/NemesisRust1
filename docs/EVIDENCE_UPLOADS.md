# Evidence uploads

Analysts can attach a file to an investigation (a bank statement, a screenshot of a scam message, a CSV export) and ask
the AI gateway questions about it. Code: `crates/rusetect-server/src/evidence.rs` (storage and the upload routes) and
`evidence_extract.rs` (extraction, [AI.md](AI.md) section 7). Tests: `crates/rusetect-server/tests/evidence.rs` and the
unit tests in both files.

Storage and retention policy are Parth's decision. The code ships safe, configurable defaults: uploads are **off**
until storage is configured, refused until an encryption key is set, deleted after 90 days, and never sent to an AI
provider until `RUSETECT_AI_EVIDENCE_UPLOADS=1` is set after the bank's legal and privacy sign-off (decision 3).

## Routes

| Route | Role | What it does |
|---|---|---|
| `POST /api/v2/evidence/uploads` | analyst or supervisor, `X-Nonce` | Stores a file sent as a multipart `file` field (optional `case_id` field) or as the raw body (`?case_id=`). `201` with the metadata |
| `GET /api/v2/evidence/uploads?case_id=` | any role | A case's stored files, newest first, at most 200: `{configured, limit_bytes, ai_extraction, files, more, unreadable}`, `ai_extraction` true when files may be sent to an AI provider (Privacy, below), `files` holding the metadata below (`extraction` for an analyst or supervisor only), `more` true when the list was cut, `unreadable` counting files that failed to decrypt. Without storage: `200 {"configured": false, "files": []}` |
| `GET /api/v2/evidence/uploads/{sha256}` | any role | Metadata: `sha256, size, media_type, case_id, uploaded_by, uploaded_at, expires_at, backend, label`, and `extraction` (the last AI extraction, labelled `extracted_unverified`) once there is one, for an analyst or supervisor only (it quotes the content) |
| `GET /api/v2/evidence/uploads/{sha256}/content` | analyst or supervisor | The file, as an attachment |
| `DELETE /api/v2/evidence/uploads/{sha256}` | supervisor, `X-Nonce` | Deletes the file, its metadata and its case links |
| `POST /api/v2/ai/evidence/{sha256}/extract` | analyst or supervisor, `X-Nonce` | Asks the multimodal route a question about the file ([AI.md](AI.md) section 7); the answer is also kept in the metadata as `extraction`, which AI reports on the case read (section 8). `422 ai_uploads_off`, nothing sent, unless `RUSETECT_AI_EVIDENCE_UPLOADS=1` |

Roles are checked by the gate and again in each handler, so demo mode is covered too. While no storage is
configured the list answers `configured: false` and every other route `503 {"evidence": "not_configured"}`.

## Screens

The case page (`#/investigations/{id}`, card "Evidence and attachments"; `web/src/workspace/EvidenceFiles.tsx`,
`web/src/lib/evidenceFiles.ts`) uploads, downloads, deletes and extracts.

- The list comes from the store (`?case_id=`), not from the audit ledger, which is one process's memory.
- Identical content keeps its first upload's case, so when that is another case the page says AI reports link the file
  there. File names are not stored; a download is named after the sha256.
- The upload sends the file as the raw body with the type the browser declares. A `.csv` name is declared as `text/csv`,
  because Windows browsers call it `application/vnd.ms-excel`; the server still decides from the content.
- Files are never previewed. Extracted statements are shown as text under a permanent "AI-extracted, unverified" label,
  each quote marked as found at its cited page or line, or not verified.
- While files may not be sent to AI providers (the default), the page says so once above the list and "Extract with AI"
  is disabled; an extraction saved earlier is still shown to analysts and supervisors.
- Without storage, or without the encryption key, the page says so when it opens and the upload is disabled. Viewers see
  the list with the controls disabled; only a supervisor can delete.

## What is accepted

- **Type from the content only.** The first bytes decide: `%PDF-` is a PDF, the PNG signature a PNG, `FF D8 FF` a
  JPEG, and valid UTF-8 without NUL bytes is text (CSV when the first lines all have the same number of commas).
  Anything else is `415 unsupported_type`. A declared Content-Type (header or multipart part) that contradicts the
  content is `415 type_mismatch`, so an HTML page sent as `image/png` is refused; `application/octet-stream` or no
  declaration says nothing, and `text/plain` and `text/csv` stand for each other.
- **Size.** 8 MB on the filesystem store, 4 MB on Redis (`413 upload_too_large` with `limit_bytes`). The upload route
  has its own body limit (8 MB plus room for multipart headers); every other route keeps the server's 2 MB.
- **Id.** The SHA-256 of the content, so the same file uploaded twice is one upload (the second refreshes its
  metadata and retention).
- **Case link.** An optional `case_id`, checked to be a plain id; it is recorded, not checked against open cases. Each
  upload with one links the file to that case in the store (see Case links).
- **No rendering.** The server never renders, converts or thumbnails an upload. Content is served only as an attachment
  (`Content-Disposition: attachment`) with the detected type, `X-Content-Type-Options: nosniff`, a
  `Content-Security-Policy: sandbox` header and `Cache-Control: no-store`. The only parsing is lopdf reading PDF page
  text during an extraction, to check quotes.

## Storage options per deployment

| Deployment | Configure | Backend | Limit | Notes |
|---|---|---|---|---|
| Standalone or Docker (`deploy/`) | `RUSETECT_UPLOAD_DIR=/data/uploads` | Filesystem: `{sha256}.bin` and `{sha256}.meta` (mode 0600) in that directory; a missing directory is created with mode 0700, an existing one keeps its permissions | 8 MB | Put the directory on an encrypted, backed-up volume that only the service user can read. Several instances need a shared volume |
| Vercel | `RUSETECT_UPLOAD_STORE=redis` (with `REDIS_URL` or `KV_URL`) | Redis keys `{prefix}evidence:{sha256}.bin` / `.meta`, set with `EX` = the retention | 4 MB | Vercel caps a request body at 4.5 MB, so larger files cannot reach the function at all. Each upload uses Redis memory until it expires: watch the Upstash quota (RUNBOOK section 2) |
| Either, unconfigured | neither variable | none | none | Uploads off: `503 {"evidence": "not_configured"}` |

`RUSETECT_UPLOAD_DIR` wins when both are set. A directory that cannot be created, or `redis` without a Redis URL,
leaves uploads off with one stderr line.

## Case links

Each upload with a `case_id` writes one link of its own, so concurrent uploads cannot lose each other's, and a file
uploaded for two cases is listed in both. A link holds the file's sha256, a SHA-256 of the case id and a time, not
encrypted.

- Filesystem: a marker file `{sha256}.{case hash}.link`. It is swept once it is past the retention and its file is gone.
- Redis: a hash `{prefix}evidence:case:{case hash}` for each case and a set `{prefix}evidence:{sha256}.cases` for each
  file. Uploading the content again, for any case, restarts the retention of all its links.
- An upload whose link cannot be written answers `503`, although the content may already be stored: send it again.
- A link is not listed when its file is gone, when it is older than the stored `uploaded_at` (the file was deleted and
  later uploaded again elsewhere), or when it is older than the case: without Redis, or after a demo reset, case numbers
  start again, and an earlier case's files must not appear on a new case with its number.
- Files stored before links existed are listed after they are uploaded again.

## Encryption at rest

- AES-256-GCM (the RustCrypto `aes-gcm` crate, Apache-2.0 or MIT) with `RUSETECT_UPLOAD_KEY`: 32 bytes in standard
  base64, for example from `openssl rand -base64 32`. The key is read from the environment only and never logged or
  returned.
- Each blob is a fresh random 96-bit nonce followed by the ciphertext. The blob's name is authenticated as associated
  data, so a file renamed or swapped under another id fails to decrypt. Metadata is encrypted the same way.
- With storage configured but the key missing or not 32 bytes of base64, uploads and reads answer `503` with
  `detail.code` `upload_key_missing`: nothing is ever stored in clear.
- Rotating the key makes earlier uploads unreadable (they fail their integrity check with a `500`). Delete them first or
  let them expire; there is no re-encryption.

## Retention

`RUSETECT_UPLOAD_TTL_DAYS`, default 90 (a value that is not a whole number from 1 keeps the default, with one stderr
line). Redis deletes expired keys itself. On the filesystem a file older than the retention (by modification time) is
deleted on access, by a sweep at start-up and by a sweep on every upload. The sweep deletes only the store's own names
(`{sha256}.bin`, `{sha256}.meta`, `{sha256}.{case hash}.link` and `.{sha256}.*` temporary files), never other files in
the directory. A supervisor can delete an upload at any time (`DELETE`, ledgered as `evidence_delete`). Saving an
extraction rewrites the metadata, which restarts its own expiry, so the content decides: once the content has expired or
been deleted the upload is gone (`404`, and AI reports no longer link it) even while its metadata is still stored, until
that expires too.

Uploading identical content again (same sha256) keeps the first upload's `uploaded_by`, `case_id` and `uploaded_at`;
the new upload is still ledgered with its own uploader and case. The stored copy is rewritten, so its retention restarts
from the new upload (`expires_at` moves forward).

## Ledger

`evidence_upload` records the uploader, sha256, size, detected type and case id; `evidence_delete` who deleted which
sha256; each extraction appends `ai_output` (hashes and ids, `input_refs: ["upload:{sha256}"]`). No file content or
extracted text enters the ledger.

## Privacy and AI providers

- **Off by default.** No uploaded content reaches an AI provider unless `RUSETECT_AI_EVIDENCE_UPLOADS` is exactly `1`;
  any other value is off. While off, extraction answers `422 ai_uploads_off` for every file type before the file is read
  or a provider is called, whatever `RUSETECT_AI_ALLOW_PII` says. The report writer cannot read upload metadata, so not
  an extraction saved earlier either, and its request names no upload; a report's `provenance.uploads` still lists the
  sha256 ids for the analyst. The copilot, agentic runs and the intel query have no upload route in either case. All of
  them can read a case's audit entries, and all but the intel query the audit ledger: an `evidence_upload` entry there
  holds the uploader, sha256, size, type and case id, never content. Text an analyst copies from a file into a case
  title, summary or comment is case data, which these AI features can read whatever the flag says.
- With it on, text and CSV files are redacted before they reach a provider, as the copilot redacts (identifiers become
  placeholders), unless every provider on the multimodal route is listed in `RUSETECT_AI_ALLOW_PII`.
- **PDFs and images cannot be redacted.** With the flag on they are sent only when every provider on the route is listed in
  `RUSETECT_AI_ALLOW_PII`; otherwise extraction answers `422 pii_unredactable` and sends nothing. Listing a provider
  means the bank accepts that customer data in uploads leaves for that provider.
- Uploaded content goes only into the user message, never the system prompt, and the extraction call has no tools.
- Extracted statements are labelled `extracted_unverified`, each quote is checked on its cited page or line
  (`verified` or `location_unverified`), and nothing is merged into a verified record. A quote shorter than 8
  characters (case folded, whitespace collapsed) is always `location_unverified`, since it could match almost anywhere.
- PDF text is read with limits: 16 MB decompressed per stream while loading and per page while extracting text, at most
  500 pages, at most 32 MB of page text in total (many pages can share one content stream). When a limit trips, or the
  text cannot be read, no quote is checked: every quote is `location_unverified` and `limitations` says why.

## Decisions for Parth

1. **Storage over 4 MB on Vercel.** Cloudflare R2 approved by Parth 2026-12-13, not built yet. Redis caps uploads at
   4 MB and Vercel's body limit is 4.5 MB. Larger files need an object store (R2, with signed direct uploads) behind the
   `BlobStore` trait, or the standalone deployment.
2. **Retention period.** Decided by Parth: 90 days by default, and an administrator sets `RUSETECT_UPLOAD_TTL_DAYS` to
   what the bank's record-keeping and data-minimisation rules require.
3. **Legal and privacy sign-off before uploads reach an external provider.** Pending, so nothing is sent: not text, CSV,
   PDFs or images, nor an earlier extraction. After the bank approves it, an administrator sets
   `RUSETECT_AI_EVIDENCE_UPLOADS=1`; text is then sent redacted, and PDFs and images stay refused until the privacy
   officer also approves listing the providers in `RUSETECT_AI_ALLOW_PII`.
4. **Key management.** One static key from the environment; a KMS or rotation with re-encryption is not built.

## Known limits

- PDF parsing runs in the server process. The limits above bound memory, not CPU time: a crafted PDF can make an
  extraction slow (up to 500 pages each decompressing up to 16 MB). Move PDF parsing to a worker with memory and time
  caps if uploads come from outside the bank.
- Images cannot be checked: every quote from an image is `location_unverified`.
- The filesystem backend relies on file modification times; a copy that resets them extends retention.
- Files stored before case links existed have no link, so no case lists them until they are uploaded again.
- A delete that races a re-upload of the same file can leave it stored but in no case's list until it is uploaded again
  or expires. An upload whose case link cannot be saved answers `503`, and the file stays stored until a retry or expiry.
- Listing reads each file's metadata in turn (two Redis round trips a file), so a case with hundreds of files lists
  slowly on a distant Redis.
