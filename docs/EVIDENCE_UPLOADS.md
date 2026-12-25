# Evidence uploads

Analysts can attach a file to an investigation (a bank statement, a screenshot of a scam message, a CSV export) and ask
the AI gateway questions about it. Code: `crates/rusetect-server/src/evidence.rs` (storage and the upload routes),
`s3.rs` (the calls to Cloudflare R2) and `evidence_extract.rs` (extraction, [AI.md](AI.md) section 7). Tests:
`crates/rusetect-server/tests/evidence.rs`, `tests/evidence_r2.rs` (R2, against a fake S3 server that checks every
signature) and the unit tests in the three files.

**The R2 storage was never run against real Cloudflare R2**, and parts and ranges were never run on Vercel. See Known
limits.

Storage and retention policy are Parth's decision. The code ships safe, configurable defaults: uploads are **off**
until storage is configured, refused until an encryption key is set, deleted after 90 days, and never sent to an AI
provider until `RUSETECT_AI_EVIDENCE_UPLOADS=1` is set after the bank's legal and privacy sign-off (decision 3).

## Routes

| Route | Role | What it does |
|---|---|---|
| `POST /api/v2/evidence/uploads` | analyst or supervisor, `X-Nonce` | Stores a file sent as a multipart `file` field (optional `case_id` field) or as the raw body (`?case_id=`). `201` with the metadata |
| `POST /api/v2/evidence/uploads/{sha256}/parts/{n}` | analyst or supervisor, `X-Nonce` | Takes part `n` (from 1) of a file over 4 MB, as the raw body (see Files over 4 MB) |
| `POST /api/v2/evidence/uploads/{sha256}/complete` | analyst or supervisor, `X-Nonce` | Joins the caller's parts and stores the file. The answer is the same as for an upload in one request |
| `GET /api/v2/evidence/uploads?case_id=` | any role | A case's stored files, newest first, at most 200: `{configured, limit_bytes, ai_extraction, files, more, unreadable}`, `ai_extraction` true when files may be sent to an AI provider (Privacy, below), `files` holding the metadata below (`extraction` for an analyst or supervisor only), `more` true when the list was cut, `unreadable` counting files that failed to decrypt. Without storage: `200 {"configured": false, "files": []}` |
| `GET /api/v2/evidence/uploads/{sha256}` | any role | Metadata: `sha256, size, media_type, case_id, uploaded_by, uploaded_at, expires_at, backend, label`, and `extraction` (the last AI extraction, labelled `extracted_unverified`) once there is one, for an analyst or supervisor only (it quotes the content) |
| `GET /api/v2/evidence/uploads/{sha256}/content` | analyst or supervisor | The file, as an attachment, or the piece of it that a `Range` header asks for |
| `DELETE /api/v2/evidence/uploads/{sha256}` | supervisor, `X-Nonce` | Deletes the file, its metadata and its case links |
| `POST /api/v2/ai/evidence/{sha256}/extract` | analyst or supervisor, `X-Nonce` | Asks the multimodal route a question about the file ([AI.md](AI.md) section 7); the answer is also kept in the metadata as `extraction`, which AI reports on the case read (section 8). `422 ai_uploads_off`, nothing sent, unless `RUSETECT_AI_EVIDENCE_UPLOADS=1` |

Roles are checked by the gate and again in each handler, so demo mode is covered too. While no storage is
configured the list answers `configured: false` and every other route `503 {"evidence": "not_configured"}`.

## Screens

The case page (`#/investigations/{id}`, card "Evidence and attachments"; `web/src/workspace/EvidenceFiles.tsx`,
`web/src/lib/evidenceFiles.ts`) uploads, downloads, deletes and extracts.

- The list comes from the store (`?case_id=`), not from the audit ledger, which also has files that were deleted or have expired.
- Identical content keeps its first upload's case, so when that is another case the page says AI reports link the file
  there. File names are not stored; a download is named after the sha256.
- The upload sends the file as the raw body with the type the browser declares. A `.csv` name is declared as `text/csv`,
  because Windows browsers call it `application/vnd.ms-excel`; the server still decides from the content.
- The page itself decides how a file travels. Up to 4 MB it is one request. A larger file goes up in parts and comes back
  in pieces, and the page says which part it is on. A part that fails because of the network or the server is tried once
  more. If it fails again, the page names the part, and nothing is attached or saved. A file that came back in pieces is
  saved only if its SHA-256 is the stored one.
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
- **Size.** 8 MB on the filesystem store, 4 MB on Redis, 25 MB on R2 (`413 upload_too_large` with `limit_bytes`). One
  request carries at most 8 MB, on R2 too; a larger file goes in parts. The upload route has its own body limit (8 MB
  plus room for multipart headers), a part at most 4 MB; every other route keeps the server's 2 MB.
- **Id.** The SHA-256 of the content, so the same file uploaded twice is one upload (the second refreshes its
  metadata and retention).
- **Case link.** An optional `case_id`, checked to be a plain id; it is recorded, not checked against open cases. Each
  upload with one links the file to that case in the store (see Case links).
- **No rendering.** The server never renders, converts or thumbnails an upload. Content is served only as an attachment
  (`Content-Disposition: attachment`) with the detected type, `X-Content-Type-Options: nosniff`, a
  `Content-Security-Policy: sandbox` header and `Cache-Control: no-store`. The only parsing is lopdf reading PDF page
  text during an extraction, to check quotes.

## Files over 4 MB: parts and ranges

Vercel refuses a request body over 4.5 MB and an answer over 4.5 MB. So a larger file is sent in parts and read back in
pieces, always through this server: there are no presigned links and the bucket is never public. Parts and `Range` work
on every store, up to that store's own size limit.

To upload:

1. Compute the SHA-256 of the whole file (lower-case hex) and cut the file into parts of at most 4 MB.
2. `POST .../{sha256}/parts/1`, then `/parts/2` and so on, each with the part as the raw body and a fresh `X-Nonce`.
   Each answers `201`. Sending a part again replaces it.
3. `POST .../{sha256}/complete` with `{"parts": 3, "case_id": "INV-1", "content_type": "application/pdf"}`. `case_id` and
   `content_type` are optional.

`complete` checks the total size and that the SHA-256 is the declared one. Then it does exactly what an upload in one
request does: type check, encryption, case link, ledger entry, same answer.

| Answer | Meaning | What to do |
|---|---|---|
| `409 part_missing`, with `part` | This analyst did not send that part, or it is older than a day | Send it, then complete again. The other parts are kept |
| `422 hash_mismatch` | The parts together are not the declared file | Nothing was stored and the parts are deleted. Start again |
| `422 bad_part` | A part number, or `parts`, that is not from 1 to the most this store takes | Correct the request |
| `422` for `case_id`, or `415 type_mismatch` | The case id is not a plain id, or the content is not of the declared type | Correct the request and complete again. The parts are kept |
| `413 upload_too_large` | A part over 4 MB, or a file over the store's limit | `limit_bytes` says which limit |
| `503` | The store could not be reached | Repeat the same call. The parts are kept |

If the client disconnects while the file is being stored, the server still finishes the work, the ledger entry included.

A part is encrypted like a file. Its name holds the file's SHA-256, the part number and a hash of the analyst who sent it,
and the encryption checks that name. So nobody can complete, replace or mix in another analyst's parts.

To download in pieces, send `Range: bytes=0-4194303`, then the next range, and so on. Each answer is `206` with
`Content-Range`. A range outside the file, or several ranges in one header, is `416 bad_range`. Check the SHA-256 of the
joined file.

**API clients on Vercel.** A request body over 4.5 MB never reaches this server: Vercel answers `413
FUNCTION_PAYLOAD_TOO_LARGE` itself, so send parts. `GET .../content` for a file over 4 MB without a `Range` answers `422
range_required` with `size` and `limit_bytes`. Outside Vercel the same request returns the whole file.

## Storage options per deployment

| Deployment | Configure | Backend | Limit | Notes |
|---|---|---|---|---|
| Standalone or Docker (`deploy/`) | `RUSETECT_UPLOAD_DIR=/data/uploads` | Filesystem: `{sha256}.bin` and `{sha256}.meta` (mode 0600) in that directory; a missing directory is created with mode 0700, an existing one keeps its permissions | 8 MB | Put the directory on an encrypted, backed-up volume that only the service user can read. Several instances need a shared volume |
| Vercel, or any server that may reach Cloudflare | `RUSETECT_UPLOAD_STORE=r2` with `RUSETECT_R2_ENDPOINT`, `RUSETECT_R2_BUCKET`, `RUSETECT_R2_ACCESS_KEY_ID` and `RUSETECT_R2_SECRET_ACCESS_KEY` | Private Cloudflare R2 bucket: objects `{prefix}evidence/{sha256}.bin` / `.meta`, parts under `{prefix}evidence/parts/` | 25 MB | Set up as below. Cloudflare holds only encrypted files, but it is one more company that holds bank data: the bank must agree |
| Vercel, small files | `RUSETECT_UPLOAD_STORE=redis` (with `REDIS_URL` or `KV_URL`) | Redis keys `{prefix}evidence:{sha256}.bin` / `.meta`, set with `EX` = the retention | 4 MB | Each upload uses Redis memory until it expires: watch the Upstash quota (RUNBOOK section 2) |
| Either, unconfigured | neither variable | none | none | Uploads off: `503 {"evidence": "not_configured"}` |

`RUSETECT_UPLOAD_DIR` wins when both are set. A directory that cannot be created, `redis` without a Redis URL, or `r2`
with a missing variable or an endpoint that is not https, or a store name that is neither `redis` nor `r2`, leaves uploads
off with one stderr line. The line names the variable and never shows a value. `{prefix}` is `RUSETECT_REDIS_PREFIX`,
`rusetect:` by default, on Redis and on R2. Changing the store does not move files that are already stored.

### Set up Cloudflare R2

Done by the owner of the Cloudflare account. The server cannot do it and has not been tried on a real bucket yet.

**Not on a demo.** With `RUSETECT_DEMO=1` the server refuses `r2`: uploads stay off, with one stderr line. The demo's keys
are published, so anybody could fill a bucket that is paid by use. The public site runs in demo mode, so R2 needs a
deployment with its own analyst keys (`RUSETECT_ANALYST_KEYS` and the secrets in RUNBOOK section 9).

1. **Turn on R2.** In the Cloudflare dashboard open **Storage & databases > R2 > Overview** and accept the plan. API tokens
   cannot be made before that. Read the current prices there.
2. **Make a private bucket.** **Create bucket**, for example `rusetect-evidence`. Choose its location now, since it cannot
   be moved later. Leave public access off: no public address, no custom domain, no CORS rule. Use a different
   bucket, or a different `RUSETECT_REDIS_PREFIX`, for a preview.
3. **Make an API token for this bucket only.** On the R2 overview page: **Account Details > API Tokens > Manage**, then
   **Create Account API token**. Permission **Object Read & Write**. **Apply to specific buckets only**, and choose the
   bucket. Copy the **Access Key ID** and the **Secret Access Key**: the secret is shown once.
4. **Set the variables.** On Vercel: the project, **Settings > Environment Variables**. For Docker: export them
   in the shell, `deploy/docker-compose.yml` passes them on. Never put a value in a file in the repository.

   | Variable | Value |
   |---|---|
   | `RUSETECT_UPLOAD_STORE` | `r2` |
   | `RUSETECT_R2_ENDPOINT` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`, without the bucket. For a bucket in the EU jurisdiction `https://<ACCOUNT_ID>.eu.r2.cloudflarestorage.com` |
   | `RUSETECT_R2_BUCKET` | the bucket's name |
   | `RUSETECT_R2_ACCESS_KEY_ID` | the Access Key ID |
   | `RUSETECT_R2_SECRET_ACCESS_KEY` | the Secret Access Key (secret) |
   | `RUSETECT_UPLOAD_KEY` | the encryption key (secret), see Encryption at rest |

5. **Deploy again, then try it.** On a test case upload a file over 4 MB, download it and delete it. If the page says
   uploads are not configured, read the server's log for the line that names the wrong variable. When an upload answers
   `503`, the log has R2's own error: `SignatureDoesNotMatch` usually means a wrong secret, `AccessDenied` a token for
   another bucket.
6. **Add the lifecycle rule** as a second safety net. The server deletes old files itself, but only while it is used. In the
   bucket: **Settings > Object Lifecycle Rules > Add rule**, prefix `rusetect:evidence/` (your `{prefix}evidence/`), delete
   objects 90 days after upload, **Save changes**. Use the same number of days as `RUSETECT_UPLOAD_TTL_DAYS`, and change
   both together: a shorter rule deletes files before the expiry date that the page shows. R2 usually removes an object
   within a day of its expiry.

## Case links

Each upload with a `case_id` writes one link of its own, so concurrent uploads cannot lose each other's, and a file
uploaded for two cases is listed in both. A link holds the file's sha256, a SHA-256 of the case id and a time, not
encrypted.

- Filesystem: a marker file `{sha256}.{case hash}.link`. It is swept once it is past the retention and its file is gone.
- Redis: a hash `{prefix}evidence:case:{case hash}` for each case and a set `{prefix}evidence:{sha256}.cases` for each
  file. Uploading the content again, for any case, restarts the retention of all its links.
- R2: two empty objects a link, `{prefix}evidence/case/{case hash}/{sha256}.{time}` to list a case's files and
  `{prefix}evidence/{sha256}.{case hash}.{time}.link` to find a file's links. Uploading the content again rewrites all of
  them, so they live as long as the file.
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
  data, so a file renamed or swapped under another id fails to decrypt. Metadata and parts are encrypted the same way,
  before they leave the server: R2 and Redis get only ciphertext and the case links.
- With storage configured but the key missing or not 32 bytes of base64, uploads and reads answer `503` with
  `detail.code` `upload_key_missing`: nothing is ever stored in clear.
- Rotating the key makes earlier uploads unreadable (they fail their integrity check with a `500`). Delete them first or
  let them expire; there is no re-encryption.

## Retention

`RUSETECT_UPLOAD_TTL_DAYS`, default 90 (a value that is not a whole number from 1 keeps the default, with one stderr
line). Redis deletes expired keys itself. On the filesystem a file older than the retention (by modification time) is
deleted on access, by a sweep at start-up and by a sweep on every upload. The sweep deletes only the store's own names
(`{sha256}.bin`, `{sha256}.meta`, `{sha256}.{case hash}.link`, `{sha256}.{analyst hash}.{n}.part` and `.{sha256}.*`
temporary files), never other files in the directory.

On R2 a file's age is the time R2 last wrote it. An expired file is refused and deleted when somebody asks
for it. An upload also starts a sweep, at most once an hour in each server process. A sweep deletes only the store's own
names and is small, because it runs during the upload: at most 100 deletions, and it lists only a few thousand names,
from a random place, so that a big bucket is covered over time. Right before each deletion it asks for the file's age
again, so a file that was uploaded again meanwhile stays. While files are left to delete, the next upload sweeps
again.

The parts of an unfinished upload are kept one day on every store; `DELETE` does not touch them. A supervisor can delete
an upload at any time (`DELETE`, ledgered as `evidence_delete`). Saving an extraction rewrites the metadata, which
restarts its own expiry, so the content decides: once the content has expired or been deleted the upload is gone (`404`,
and AI reports no longer link it) even while its metadata is still stored, until that expires too.

Uploading identical content again (same sha256) keeps the first upload's `uploaded_by`, `case_id` and `uploaded_at`;
the new upload is still ledgered with its own uploader and case. If the store cannot say who came first, the upload
answers `503` and changes nothing. After a change of the encryption key nobody can read who came first, so the new upload
replaces the old one. The stored copy is rewritten, so its retention restarts
from the new upload (`expires_at` moves forward).

## Ledger

`evidence_upload` records the uploader, sha256, size, detected type and case id; `evidence_delete` who deleted which
sha256; each extraction appends `ai_output` (hashes and ids, `input_refs: ["upload:{sha256}"]`). A file sent in parts
gets one `evidence_upload` entry, at `complete`, and none for the parts. No file content or extracted text enters the
ledger.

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
- A file over 8 MB is never sent: extraction answers `422 ai_file_too_large`.
- Uploaded content goes only into the user message, never the system prompt, and the extraction call has no tools.
- Extracted statements are labelled `extracted_unverified`, each quote is checked on its cited page or line
  (`verified` or `location_unverified`), and nothing is merged into a verified record. A quote shorter than 8
  characters (case folded, whitespace collapsed) is always `location_unverified`, since it could match almost anywhere.
- PDF text is read with limits: 16 MB decompressed per stream while loading and per page while extracting text, at most
  500 pages, at most 32 MB of page text in total (many pages can share one content stream). When a limit trips, or the
  text cannot be read, no quote is checked: every quote is `location_unverified` and `limitations` says why.

## Decisions for Parth

1. **Storage over 4 MB on Vercel.** Cloudflare R2 approved by Parth 2026-12-13. Built, with parts through the server
   instead of signed direct uploads, so that files are encrypted before they reach R2. Not switched on and not tried on
   real R2: Parth turns R2 on and follows "Set up Cloudflare R2". It does not work on the public site while that is a demo.
2. **Retention period.** Decided by Parth: 90 days by default, and an administrator sets `RUSETECT_UPLOAD_TTL_DAYS` to
   what the bank's record-keeping and data-minimisation rules require.
3. **Legal and privacy sign-off before uploads reach an external provider.** Pending, so nothing is sent: not text, CSV,
   PDFs or images, nor an earlier extraction. After the bank approves it, an administrator sets
   `RUSETECT_AI_EVIDENCE_UPLOADS=1`; text is then sent redacted, and PDFs and images stay refused until the privacy
   officer also approves listing the providers in `RUSETECT_AI_ALLOW_PII`.
4. **Key management.** One static key from the environment; a KMS or rotation with re-encryption is not built.

## Known limits

- **R2 was never tested for real.** The signature was checked with the examples AWS publishes. The storage was tested with a
  fake S3 server in this repository and once by hand with the `moto` S3 server, which checks signatures. Real R2 can
  still behave differently: do step 5 of the setup before anyone relies on it. The 4.5 MB limits of Vercel come from its
  documentation and were not tried either.
- Each piece of a download reads and decrypts the whole file, so a 25 MB file is read from R2 seven times. At most four
  files being joined or downloaded are in the server's memory at once; other such requests wait.
- The page needs https (or `localhost`) to send parts, because the browser computes SHA-256 only there. Over plain http it
  sends the file in one request, at most 8 MB.
- PDF parsing runs in the server process. The limits above bound memory, not CPU time: a crafted PDF can make an
  extraction slow (up to 500 pages each decompressing up to 16 MB). Move PDF parsing to a worker with memory and time
  caps if uploads come from outside the bank.
- Images cannot be checked: every quote from an image is `location_unverified`.
- The filesystem backend relies on file modification times; a copy that resets them extends retention.
- Files stored before case links existed have no link, so no case lists them until they are uploaded again.
- A delete that races a re-upload of the same file can leave it stored but in no case's list until it is uploaded again
  or expires. An upload whose case link cannot be saved answers `503`, and the file stays stored until a retry or expiry.
- Listing reads the metadata of 16 files at a time (two calls to the store for each file), so a case with hundreds of
  files still lists slowly on a distant store. On Redis this can open up to 16 connections for a moment.
- An AI report names at most as many uploads of a case as the list shows: the newest 200.
