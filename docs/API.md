# API: website endpoints

The endpoints the website's dashboard, transaction, network, alert and case pages read and write. The scoring,
review, evidence and model routes are listed in `/docs` (Swagger UI, `/openapi.json`); the signed webhook is in
[live.md](live.md). Code: `crates/rusetect-server/src/intel.rs` (reads), `workflow.rs` (case work) and
`crates/rusetect/src/narrative.rs` (the narrative draft). Tests: `crates/rusetect-server/tests/intel.rs` and `intel_auth.rs`.

Nothing here scores a payment or runs a second model. Every value is read from what the engine, the live store and the
review desk already hold, and each response says where it came from.

## Access

| Routes | Demo mode | With `RUSETECT_ANALYST_KEYS` |
| --- | --- | --- |
| `GET /api/v2/dashboard`, `/alerts`, `/transactions`, `/transactions/{id}`, `/graph`, `/investigations`, `/investigations/{id}`, `/investigations/{id}/narrative`, `/messages`, `/whoami` | open (`/whoami` needs a key) | `X-Analyst-Key` of any role (viewer, channel, analyst, supervisor); else `401` |
| `POST /api/v2/alerts/{id}/triage`, `/investigations`, `/investigations/{id}/actions` | a demo analyst or supervisor key | analyst or supervisor key; viewer and channel get `403`, no key `401` |
| `POST /api/v2/ai/copilot`, `/ai/intel/query` | open (needs AI configured) | `X-Analyst-Key` of any role and a fresh `X-Nonce`; their reads use the same key |
| `POST /api/v2/ai/runs`, `/ai/runs/{id}/advance`, `/pause`, `/resume`, `/cancel`, `/checkpoints/{cid}/approve`, `/reject`, `/performed` | a demo analyst or supervisor key (checked in the handler) | analyst or supervisor key and a fresh `X-Nonce`; viewer and channel `403`; reads during `advance` use the caller's key |
| `GET /api/v2/ai/runs/{id}` | open | `X-Analyst-Key` of any role |
| `POST /api/v2/ai/reports`, `PUT /api/v2/ai/reports/{id}`, `POST /ai/reports/{id}/request_approval`, `/approve`, `/reject` | a demo analyst or supervisor key (checked in the handler) | analyst or supervisor key and a fresh `X-Nonce`; viewer and channel `403`; only the author requests approval and neither the author nor an editor may approve or reject (`409 same_analyst`) |
| `GET /api/v2/ai/reports?case_id=`, `/ai/reports/{id}`, `/ai/reports/{id}/export` | a demo analyst or supervisor key (checked in the handler) | analyst or supervisor key; viewer and channel `403` (a report quotes upload extractions and may be an STR draft) |
| `POST /api/v2/evidence/uploads`, `POST /api/v2/evidence/uploads/{sha256}/parts/{n}`, `/complete`, `GET /api/v2/evidence/uploads/{sha256}/content`, `POST /api/v2/ai/evidence/{sha256}/extract` | a demo analyst or supervisor key (checked in the handler) | analyst or supervisor key (the POSTs also a fresh `X-Nonce`); viewer and channel `403` |
| `GET /api/v2/evidence/uploads?case_id=`, `GET /api/v2/evidence/uploads/{sha256}` | a known demo key | `X-Analyst-Key` of any role |
| `DELETE /api/v2/evidence/uploads/{sha256}` | the demo supervisor key (checked in the handler) | supervisor key and a fresh `X-Nonce`; other roles `403` |
| `POST /api/v2/demo/reset`, `/demo/next` | open | refused to every role: `403` with `detail.code` `demo_route_refused` for a supervisor (the reset would clear the audit log), `403` for other roles, no key `401` |

Writes also need a fresh `X-Nonce` (8 to 128 characters, not seen in the last 10 minutes; `409` otherwise), as a review
does. With Redis a nonce is good once over all instances. When it cannot be checked, the answer is `503` with `Retry-After` and
nothing was done: send the request again with a fresh nonce.

**Request limit.** A client is one IPv4 address or one IPv6 /64. It can send `RUSETECT_RATE_LIMIT` requests in 10 seconds to all `/api` routes together (over all instances
with Redis), and as many to the payment webhook of each instance. After that the answer is `429`: wait and send again. `POST
/api/v2/payments/batch` counts as one request and one more for each 16 KiB of its body. Batches run one at a time. When the waiting ones hold more than 8 MiB, the
answer is `503` with `Retry-After` and nothing of the batch was scored.

**Review decisions and the alert version (P-02).** `POST /api/v2/alerts/{id}/review` takes an optional
`expected_version`: the alert's version as you loaded it, which is the length of its `actions` list (every decision,
triage change, comment and system event adds one; none is removed). When the alert has moved on, the answer is `409`
with `{"detail": {"code": "stale_alert_version", "version": <current, or null when another instance won the race>,
"message": ...}}` and nothing is recorded: no ledger entry, no alert change. Reload the alert and decide again. With
Redis the write-back is a compare-and-set on the stored alert (one Lua script), so of two instances deciding the same
alert at once one gets the `409`. The loser's ledger entries are never removed: an `alert_action_void` entry names
them (`voided_seqs`, `voids` by hash, `reason` `stale_alert_version`), and the evidence pack lists them under
`voided_seqs` and `voided_hashes` (signed with the pack; two entries can share a `seq`, so match by hash). Audit entries that were changed or removed in Redis are not in the pack; `refused_audit_entries` (only when there are any) lists their places in the stored log ([live.md](live.md), "The audit log"). A block publishes to the consortium only after its compare-and-set succeeds. If the block stands and was published but any error stops saving the published record on the alert, the answer is `200` with the alert, `published` and `warning: "published_record_not_saved"`: the block went through, do not decide again. Without `expected_version` the request is accepted as before, for existing clients;
such a client still overwrites a decision it never saw (last decision wins). Requiring it is S-01 (`TODO(S-01)` in
`lib.rs` `v2_review`). With Redis, each entry in an alert's `actions` gets an `id`, generated by the server (not sent
by clients); it is hashed into the signed evidence pack's `pack_hash`, and so into the consortium publish hash. Triage, case tagging and the other routes do not take a version yet. Within the analyst roles: an analyst can assign work to themselves only, a supervisor to any analyst or
supervisor (`403` / `400`); reopening a closed investigation needs a supervisor.

## What is stored

Three kinds of stored payment decision are read (`source` in every row):

| `source` | What | Kept |
| --- | --- | --- |
| `live` | events ingested by `POST /api/v2/events/payment`, approved ones included | memory: every event of the process, up to `RUSETECT_MAX_EVENTS` (default 100,000; a new event is then refused with 503). Redis: the newest 200 are listed (the feed); every flagged one stays as an alert; any event is found by id for 7 days |
| `assess` | alerts opened by `POST /api/v2/assess` | flagged payments only; an approved `/assess` or `/payment` call is counted by the engine but not stored |
| `demo_stream` | the Live Console replay of recorded IBM AMLworld (synthetic) payments | the latest 60 escalated rows; `demo: true` on every row |

Every list response carries `window` (store kind, live events ingested, how many were read, rows by source) and `data`:
`live`, `demo_stream`, `mixed` or `none`. A page must show `demo_stream` rows as demonstration data.

`band` is the action of the final decision: `allow`, `verify`, `hold` or `block`. A live event the payment model did not
score has the band `shadow_review`, unless the account-takeover check raised it: no decision, so it is counted neither as allowed nor as
flagged ([live.md](live.md), section 3). A `block` band is a recommendation to
the review desk: the payment's alert stays `open` until two analysts approve the block (`/review`). No route here
blocks anything.

## GET /api/v2/live

`{durable, store, events}`: the latest 50 live events, newest first, as the webhook answered them. `action` (optional:
`allow`, `verify`, `hold`, `block` or `shadow_review`, else `422`) lists up to 200 events with that action; what is
searched is in [live.md](live.md), section 5.

## GET /api/v2/dashboard

Query: `bucket` = `hour` (default) or `day`.

Each metric is `{"value": ..., "source": "..."}`.

- `data`: `kind`, `live_events`, `demo_payments_replayed`.
- `payments`: `scored` and `by_decision` (engine counters, this instance), `seen` (scored plus history loaded without
  scoring), `live_events` (store sequence), `demo_replayed`, `stored`, `flagged`, `by_band` (stored decisions read).
- `alerts`: `total`, `open` (not yet released or blocked), `closed`, `by_status`, `by_priority`, `unassigned`.
- `investigations`: `total`, `by_status`, `by_priority`, `sla_breached`.
- `entities`: `flagged_payees` (distinct payees named in alerts), `ring_cases`, `accounts_tracked`, `campaigns`.
- `typologies`, `reason_codes`: top ten motif names and SHAP reason features among flagged stored decisions.
- `messages`: the lure detector's counters.
- `activity`: `series` of up to 72 buckets by payment timestamp, each `{t, total, allow, verify, hold, block, shadow_review}`.
- `detection`: `demo_stream_truth` (tp / fp / fn against the synthetic labels of the replay, null without a replay);
  `confirmed_fraud` is null: no confirmed-fraud outcome is stored.
- `health`: engine, hardening, message model, account-takeover check, sanctions and payee check loaded; store; `ready`; version;
  ruleset; `automated_blocking: false`.
- `drift`: the monitor's status (`GET /api/v2/drift` has the detail).

## GET /api/v2/transactions

Query (all optional): `account`, `bank` (either side of the payment; together they must match the same side), `band`,
`source`, `typology` (a motif name: `cycle`, `scatter_gather`, `pass_through`, `fan_in`, `fan_out`), `min_amount`,
`max_amount`, `format`, `currency` (the stored value, matched exactly), `from`, `to` (`YYYY-MM-DD` or `YYYY-MM-DD HH:MM`,
UTC, by payment timestamp), `sort` (`time`, `amount` or `risk`; default `time`), `order` (`desc` or `asc`; default `desc`),
`limit` (default 50, at most 200), `offset`. A bad value is `422`. `sort=amount` compares the stored numbers and does not
convert currencies. A payment without the sorted value comes last in both orders; equal values keep the newest first.

Returns `{total, offset, limit, data, transactions, window}`, newest payment first by default. A row: `id`, `source`, `demo`,
`timestamp`, `from_bank`, `from_account`, `to_bank`, `to_account`, `amount`, `currency`, `format`, `risk`, `band`,
`decision`, `typologies`, `reasons`, `alert_id`, `alert_status`; live rows add `event_id`, `seq`, `received_at`,
`payment_decision`, `context_band`, `account_takeover`, `ledger`, `store`, `unscored`; demo rows add `case_id` and `synthetic_label`.

`id` is the event id (live), the alert id (assess) or `D-` plus a hash of the feed row (demo).

## GET /api/v2/transactions/{id}

`404` for an unknown id. Returns:

- `transaction`: the row above.
- `risk`: `score`, `band`, `decision`, and the `verify` / `hold` / `block` thresholds of `cascade_config.json`.
- `explanations`: `model_reasons` (tree-SHAP contributions of the L2 XGBoost model), `motif_reasons` (the temporal
  motifs the payment completed), `available`, and a `note` saying why when there are none (an approved payment; a payment
  not scored; Redis mode, whose bank-scale path returns no reason codes).
- `model`: `service_version`, `ruleset`, `trained_on`, `hardened`. The model files carry no version of their own.
- `alert`: status, shown decision, triage fields, investigation id and actions, or null.
- `related_accounts`: up to 50 accounts one stored payment away from the payer or the payee, with the relation,
  payment count, total and flagged count.
- `beneficiary_history`: for the payee: payments, distinct payers, total, flagged, first and last seen, the newest 50.
- `timeline`: the audit entries naming the event or its alert, from every instance (Redis) or this process (memory).

## GET /api/v2/graph

Query: `account` (required), `bank`, `depth` (1 to 3, default 1), `from`, `to`, `limit` (accounts, default 100, at most
300). `404` when no stored payment names the account.

- `nodes`: accounts (`id` `account:<bank>:<account>`, `depth`, `seed`, `sent`, `received`, `flagged_payments`, up to 10
  `alerts`, `indicators`) and banks (`bank:<code>`).
- `edges`: one `payment` edge per stored payment, directed payer to payee, with `amount`, `currency`, `timestamp`,
  `band`, `risk`, `typologies` and `evidence` (`source`, `transaction`, `event_id`, `alert_id`, `ledger`, `demo`); and
  one `held_at` edge from each account to its bank.
- `counts`, `truncated` (the account or the 1,000 payment bound was hit), `limits`, `data`, `window`.
- `indicators` on an account are `motif` (the motif names of its flagged payments, with up to five payment ids as
  evidence) and `ring_case` (the engine's ring linker, this instance). They are leads for an analyst: the response's
  `disclaimer` says that neither a link nor an indicator is a finding, and a page must not present them as one.
- `not_available`: devices, customers and merchants. Stored payments name accounts and banks only.

## GET /api/v2/alerts

Every answer is one page, newest first; without parameters it is the newest 200 alerts and a `next` cursor (until
P-01 it was a plain array of every alert). Each alert carries `demo`: `true` for an alert opened by `POST /api/v2/assess` on a demo-mode instance (public demo
keys, replays and fictional fixtures), `false` for every alert from the signed webhook and on an instance with
configured keys. The website labels only the `demo: true` rows as demonstration data.

The page is searched, filtered and sorted by the server:

| Parameter | Meaning |
| --- | --- |
| `q` | text in the alert id, payer or payee (`bank:account`), event id, typology, assignee, investigation id or shown decision (case-insensitive, at most 200 characters) |
| `status` | the decision status (`open`, `held`, `customer_verification`, `block_pending_second_approval`, `released`, `blocked`, ...) |
| `band` | the band of the alert's shown decision: `verify`, `hold` or `block` (`Hold + recommend block`, a recommendation only; two analysts decide). `allow` matches nothing, because an approved payment opens no alert |
| `state`, `priority`, `assigned_to` | the triage fields: `state` is `new`, `in_progress`, `escalated` or `done`; `priority` is `low`, `medium`, `high` or `critical`; `priority=none` and `assigned_to=unassigned` find the unset ones |
| `demo` | `true` or `false` |
| `sort`, `order` | none (arrival order, newest first, the default), `time` (payment time), `score`, `id`, `priority`, `assignee`, `status`, `source`, `typology`, `entity`, `txn`; `asc` or `desc` (default `desc` for time, score and priority; with no `sort`, `order=asc` returns the oldest-arrived first) |
| `limit`, `offset` | page size 1 to 200 (default 200) and start |

Answer: `alerts` (the page), `total` (matching), `all` (before the filters), `offset`, `limit`, `next` (the `offset`
of the following page, or `null` on the last), `sort`, `order`,
`assignees` (every assignee, for a filter list) and `demo` (how many matching alerts are demo). An unknown `band`, `state` or
`priority`, a bad `sort`, `order` or `demo`, or a non-number `limit` or `offset` is a `422`.

## GET /api/v2/whoami

The analyst id and role behind the presented `X-Analyst-Key` (`{analyst, role, demo_mode}`), so the website can
disable what the role or the four-eyes rule would refuse (an analyst who approved a block cannot give the second
approval; the server refuses it anyway). `401` without a known key. The key itself is never returned.

## POST /api/v2/alerts/{id}/triage

Body, at least one of: `assignee`, `priority` (`low`, `medium`, `high`, `critical`), `state` (`new`, `in_progress`,
`escalated`, `done`), `sla_hours` (above 0, at most 2160), `comment` (at most 1,000 characters).

The fields are stored under the alert's `workflow` (`assignee`, `priority`, `state`, `sla_due`); the change and the
comment are added to its `actions`, and the evidence pack carries both. The alert's decision `status` is not touched.
The first priority sets `sla_due` from the desk default (critical 4 h, high 24 h, medium 72 h, low 168 h; a default of
this desk, not a regulatory deadline) unless `sla_hours` is given. Returns the alert.

## Investigations

`POST /api/v2/investigations`: body `title` (1 to 200 characters), `alert_ids` (1 to 50, each alert in one
investigation at a time: `409`), and optionally `summary`, `priority` (default `medium`), `assignee`, `sla_hours`.
Returns the investigation: `case_id` (`INV-00001`), `status`, `priority`, `assignee`, `alert_ids`, `created_by`,
`created_at`, `updated_at`, `sla_due`, `sla_breached`, `comments`, `history`, `closure`.

`GET /api/v2/investigations`: query `status`, `assignee`, `priority`, `limit` (default 100, at most 500).

`GET /api/v2/investigations/{id}`: the investigation, its alerts as they are now (status, payment, triage fields, the
evidence link) and `audit_entries`: the audit entries that name the case or one of its alerts, and the deletes of files
uploaded to it.

`POST /api/v2/investigations/{id}/actions`: body `action` and its field.

| `action` | Field | Rule |
| --- | --- | --- |
| `assign` | `assignee` | analyst: themselves; supervisor: anyone |
| `priority` | `priority` | |
| `status` | `status`: `open`, `in_progress`, `pending` | not while a closure request is pending |
| `sla` | `sla_hours` | |
| `comment` | `text` | at most 200 per investigation; allowed on a closed one |
| `add_alert` | `alert_id` | at most 50 alerts |
| `request_close` | `text` (the reason) | status becomes `pending_closure` |
| `approve_close`, `reject_close` | | a different analyst or supervisor than the requester (`400` four-eyes) |
| `reopen` | | supervisor; only a closed investigation |

Maker-checker is supported for the closure, on the same footing as the block approval: two authenticated people. A
closed investigation accepts only `comment` and `reopen`. Closing one decides no payment: its alerts keep their status.

## GET /api/v2/investigations/{id}/narrative

A draft narrative of the investigation, built from fixed templates (`generated_by: "template v1"`), not a language model.
It reads only stored data: the investigation (history, comments, closure), the evidence pack of each alert the desk still
holds, the live record of a webhook event (account-takeover result) and the desk's campaigns. Same roles as the other case reads;
`404` for an unknown investigation. It never blocks, releases or changes anything, and the same stored data gives the
same draft (`digest`, SHA-256 of the statements, checks and questions).

- `requires_human_review: true`, `status: "DRAFT - requires analyst review"`, `notice`, `decides_nothing`.
- `sections`: `summary`, `timeline`, `signals` (signals explained), `related_evidence`, `analyst_conclusions`.
- `statements`: `{id, section, type, template_id, text, sources}`. `type` is one of:

| `type` | What |
| --- | --- |
| `observed_fact` | copied from a stored payment, alert or ledger entry |
| `model_output` | the cascade's risk and decision, tree-SHAP reasons, temporal motif features, message model, the account-takeover check |
| `rule_finding` | a context rule that fired (with its ruleset), the context layer raising a decision, the consortium registry, a campaign link |
| `interpretation` | a fixed, conservative phrasing ("consistent with ...", never "is fraud") of signals that fired, sourced to them |
| `analyst_conclusion` | only case comments, the closure reason, and analysts' review decisions and notes on the alerts |

- `sources`: at least one per statement (a statement without one is dropped), each `{kind, ...}`: `alert` (`id`),
  `transaction` (`id`, the id `/transactions/{id}` takes), `ledger` (`seq` and `hash` of an entry in `GET /api/v2/audit`), `evidence_pack`
  (`alert_id`, `pack_hash` as returned by `/alerts/{id}/evidence` at generation time), `comment` (`case_id`, `index`).
- `suggested_checks` and `open_questions`: `{id, template_id, text, sources}`, chosen by which signals fired (KYC of a
  pass-through account, next-hop tracing, payer contact, message review, device history, campaign alerts, sanctions and
  payee-name screening, which stored payments cannot run since they carry no names, and signature verification).
- `inputs`: the alerts, transactions and pack hashes read, and the case's ledger seqs.
- `llm_rephrase: {enabled: false}`: an optional, operator-configured rephrasing hook is documented only. Nothing calls
  an external API.

The website shows the draft in the case workspace and on `#/assistant`. Accepting it saves the analyst's edited text
with `POST /api/v2/investigations/{id}/actions` (`action: "comment"`, a fresh `X-Nonce`), so it is in the ledger like
any comment; a viewer or channel key gets `403`.

## Investigation report (website)

`#/reports/{id}` builds a printable report in the browser (print CSS, browser print to PDF; no new dependency) from
`/investigations/{id}`, `/transactions/{id}`, `/alerts/{id}/evidence`, the narrative and `/audit`. Its verification
section calls `POST /api/v2/verify` for each pack and `GET /api/v2/audit` when the report is rendered and shows
"Verified" or "Chain valid" only when those calls return `valid: true` / `chain_valid: true`; otherwise "Not verified"
with the reason. The signature covers `{pack_hash, alert_id}` as signed by this instance when the pack is read;
`/api/v2/verify` accepts this server's key and the earlier ones it is configured with (`RUSETECT_SIGNING_PUBLIC_KEYS_PREVIOUS`). The
pack hash is not recomputed independently (there is no `/api/v2/evidence/verify` yet). "Download JSON" saves the data
the report shows; each alert links its STR draft (`/alerts/{id}/str`).

## Scam intelligence (website `#/scam`)

The page scores a message with `POST /api/v2/message` (body `text` of 1 to 5,000 characters, `channel`, and optionally
`bank` with `account` to link it to that payer for lure fusion; an empty or oversized text is `422`). The response is the
model's own: `band` (`safe`, `caution`, `high`), `risk` and `model_risk`, `workflow`, `tactics`, `hard_signals`,
`key_phrases` (the n-grams with the largest positive contribution; the page marks them where they occur literally and
keeps no phrase list of its own), `entities`, the lure `alert` outcome, and `message_id`.

### GET /api/v2/messages

The message history: the last 200 scored messages (`MSG_LOG_MAX`), newest first. Query: `q` (substring of the redacted
text), `band` (`safe`, `caution`, `high`; else `422`), `limit` (default 50, at most 200). Each row: `message_id`, `at`,
`channel`, `text` redacted with the context layer's `redact` (links, e-mails, UPI ids, phones, accounts and codes become
`[LINK]`, `[UPI]`, `[PHONE]` and the like), `band`, `risk`, `model_risk`, `workflow` label, `tactics`, `hard_signals`,
`key_phrases` (redacted), `entity_counts` (counts only), `notified`, `alert_reason`. The response also gives `total`,
`stored`, `capacity`, `scope` and `model` (the served model's `meta` and thresholds; the backend publishes no version
string for it). Kept in the process's memory: a restart or `POST /api/v2/demo/reset` empties it, and with Redis each
instance keeps its own log (a shared log would need a Redis list like the live feed).

Linked payments are read from `GET /api/v2/alerts`: an alert is linked only when the lure memory raised its payment
(reasons "Payer received a scam-like message" or "Payee named in a scam message"). Campaigns come from
`GET /api/v2/campaigns`. A history row is not joined to an alert.

## Behavioural intelligence (website `#/behaviour`)

Every form is a consent-based demonstration started by the visitor; values go only to this server. Endpoints used:
`POST /api/v2/behaviour/enrol` and `/check` (the browser sends mean key-down to key-down times per letter pair, from
what the visitor typed or from a labelled synthetic generator; three enrolments make a profile), `POST
/api/v2/authenticate` and `/challenge/verify` (account-takeover check; `model_version` from the response), `POST
/api/v2/identity/check`, `POST /api/v2/duress/register` and `/payments/confirm`. Session signals are read from stored
`/api/v2/assess` alerts (`assessed.context.session_detail`: points, cues, coercion index, identity, forced verify).

Not served: mouse dynamics (`crates/rusetect/src/mouse_dynamics.rs` needs a per-customer model fitted against an
impostor population the server does not ship, and `results/balabit_eval.json` is desktop mouse data, not phone touch),
behaviour summary counts, and account-takeover or typing history. Typing profiles, the state of the account-takeover check and duress PINs are in
memory only.

## POST /api/v2/ai/copilot

Asks the copilot about the page in view: body `{"conversation_id"?, "message", "context": {"page", "selection"?: {"kind",
"id"}}}`, answer a server-sent event stream (`meta`, `delta`, `tool_call`, `tool_result`, `statement`, `usage`, `done`
or `error`). The model reads only through the allowlisted GET routes of this page (and `/v2/audit`, `/v2/model-card`)
with the caller's own key, writes nothing, and every statement it keeps cites an id or route a read returned in the
same turn. `503 {"ai":"not_configured"}` without an AI route. Text is plain (no HTML). Full contract, limits and
redaction: [AI.md](AI.md) section 4.

## POST /api/v2/ai/intel/query

Asks a question in plain language over the stored data: body `{"question", "scope"?: {"account"?, "bank"?, "case_id"?,
"from"?, "to"?}}`. The model only translates the question into a plan of at most 4 reads over `/v2/alerts`,
`/v2/transactions`, `/v2/graph`, `/v2/cases`, `/v2/investigations/{id}`, `/v2/dashboard` and `/v2/stats`, with typed,
bounded parameters (no paths, no SQL); the server validates it (`422 invalid_plan`, nothing run, when it fails), applies
the scope, runs the reads with the caller's key and asks the model to answer from the results. The answer is `{plan,
results_summary[], statements[{id, type, text, sources}], statements_dropped, limitations[], synthetic, provider,
model, run_id, ledger_seq, ...}`: every statement cites an id or read a step returned, and `limitations` (written by
the server) says what the backend does not hold (devices, IP addresses, locations, balances, KYC) or did not read
(further pages, graph bounds). `503 {"ai":"not_configured"}` without an AI route. Full contract: [AI.md](AI.md)
section 6.

## Evidence uploads: /api/v2/evidence/uploads

`POST /api/v2/evidence/uploads` takes a PDF, PNG, JPEG or UTF-8 text/CSV file, as a multipart `file` field (with an
optional `case_id` field) or as the raw body (`?case_id=`). The server decides the type from the content's first bytes
only: `415` with `detail.code` `unsupported_type` for anything else and `type_mismatch` when the declared Content-Type
disagrees. The id is the SHA-256 of the content. `201` returns `{sha256, size, media_type, case_id, uploaded_by,
uploaded_at, expires_at, backend, label, ledger_seq}` and the ledger gets an `evidence_upload` entry (uploader, sha256,
size, type, case; never the content). Limits: 8 MB on the filesystem store, 4 MB on Redis, 25 MB on Cloudflare R2
(`413 upload_too_large`), and 8 MB in one request.

A larger file, and any file over 4 MB on Vercel, is sent in parts of at most 4 MB: `POST .../{sha256}/parts/{n}` (`n` from
1, the part as the raw body, `sha256` that of the whole file; `201 {sha256, part, size}`), then `POST
.../{sha256}/complete` with `{"parts", "case_id"?, "content_type"?}`, which answers as an upload in one request does.
Errors: `409 part_missing` (with `part`), `422 hash_mismatch`, `422 bad_part`. A part belongs to the analyst who sent it
and is kept one day.

`GET /api/v2/evidence/uploads?case_id=` lists a case's stored files, newest first and at most 200, as `{configured,
limit_bytes, ai_extraction, files, more, unreadable}`; it reads the store, so it survives a restart. `ai_extraction` says
whether files may be sent to an AI provider.
`GET .../{sha256}` returns the metadata, `GET .../{sha256}/content` the file as an attachment (detected type,
`nosniff`, a sandbox policy). `content` takes one `Range: bytes=...`: `206` with `Content-Range`, or `416 bad_range`. On
Vercel an answer over 4 MB is `422 range_required` (with `limit_bytes` and `size`): ask for the file in ranges.
`DELETE .../{sha256}` deletes it and appends `evidence_delete`. Without storage the list answers `200 {"configured":
false, "files": []}` and every other route `503 {"evidence":"not_configured"}`; with storage but no
`RUSETECT_UPLOAD_KEY` uploads and reads answer `503` with `detail.code` `upload_key_missing`.

`POST /api/v2/ai/evidence/{sha256}/extract` with `{"question"}` asks the multimodal AI route about one upload and returns
typed statements (`fact`, `model_output`, `interpretation`, `recommendation`), each with citations `{kind: "upload",
sha256, page, line, quote, verification}`. Every statement is labelled `extracted_unverified`. Off by
default: until `RUSETECT_AI_EVIDENCE_UPLOADS=1` is set, it answers `422` with `detail.code` `ai_uploads_off` for every
file and sends nothing. With it on, a file over 8 MB answers `422 ai_file_too_large`. Storage, retention, encryption and
privacy: [EVIDENCE_UPLOADS.md](EVIDENCE_UPLOADS.md); the AI contract: [AI.md](AI.md) section 7.

## Agentic runs: /api/v2/ai/runs

`POST /api/v2/ai/runs` with `{"objective", "case_id"?}` creates a run and the model plans it at once; the answer is
the run. `POST .../{run_id}/advance` runs at most 5 model calls or 60 s and saves the run, so a run continues over
several calls on any instance (state in Redis `ai:run:{id}`). `GET .../{run_id}` returns `{run_id, objective,
status, plan[], steps[{n, tool, args, ok, error?, refs[]}], checkpoints[{id, kind, detail, status, request}],
summary{statements[]}, limits, usage, provenance}`. `pause`, `resume`, `cancel` change the status. The model only
reads (the copilot's GET allowlist, with the key of whoever calls `advance`) and proposes writes: a proposal is a
checkpoint, and `.../checkpoints/{cid}/approve` only marks it approved and returns the exact request for the analyst
to send with their own key and nonce; the server never sends it. Payment decisions and `approve_close` are refused
even as proposals. Full contract: [AI.md](AI.md) section 5.

## AI report drafts: /api/v2/ai/reports

`POST /api/v2/ai/reports` with `{"case_id", "kind"}` (`case_summary`, `str_draft`, `executive_summary` or
`timeline`) asks the model to read the case through the copilot's GET allowlist (plus upload metadata with its last
extraction, only when `RUSETECT_AI_EVIDENCE_UPLOADS=1`), with the caller's key, and to draft sections of typed statements (`fact`, `model_output`,
`interpretation`, `recommendation`) with sources; statements without a source read in that report are dropped, and
contradictions and missing information are separate lists. The answer is the stored report, `status: "draft"`,
`generated_by: "llm"`, with a `provenance` block (evidence pack hashes, case ledger seqs, ruleset, model hashes, `uploads` linked
to the case and `uploads_read`, every upload whose details the model read, linked or not,
provider, model, model_version, timestamps, the `ai_output` entry) and `banner: "AI-generated draft — not approved"`.
`PUT .../{id}` edits statement text while a draft (flagged `edited_by_human`, ledgered); the author calls
`.../request_approval`, and another analyst or a supervisor `.../approve` (status `approved`; nothing is filed) or
`.../reject` (back to draft); the author and every editor get `409 same_analyst`. `approve` and `reject` require
`{"expected_updated_at"}` (`422` without it) and `PUT` takes it optionally: when the report changed since, `409 stale_report` and nothing happens.
`GET /api/v2/ai/reports?case_id=` lists a case's reports (kind, status, author, dates, approver; no text), newest first. `GET .../{id}` and `GET .../{id}/export?format=json|md` (analyst or supervisor) read and download it
with the provenance and, until approved, the banner. Kept in Redis `ai:report:{id}` for `RUSETECT_AI_REPORT_TTL_DAYS`
(default 90). The template narrative (`generated_by: "template v1"`) above is separate. Full contract: [AI.md](AI.md)
section 8.

## Ledger

Every triage and every investigation action appends an entry to the hash-chained ledger (`GET /api/v2/audit`,
`chain_valid`): `alert_triage` (alert, analyst, changes) and `case_event` (investigation, analyst, action, status,
detail). Comment and reason texts stay in the alert or investigation; the ledger holds their SHA-256. An
investigation's `history` rows carry the `ledger_seq` and `ledger_hash` of their entries.

`GET /api/v2/audit` answers one page: the newest `limit` entries (1 to 200, default 200) before the place `before`
(default: all), oldest first, plus `total`, `limit` and `next` (the `before` of the preceding page, or `null` at the
first entry). Pass `before=next` until `next` is `null` to read every entry. A bad `limit` or `before` is a `422`.

- With Redis the log holds the entries of every instance, and of processes that have ended. In memory mode and in the demo
  it is the log of this process.
- Each entry has `seq`, `chain` (the process run that wrote it), `at`, `type`, its own fields, `prev` and `hash`. `seq` counts
  inside one chain, so with Redis two entries can have the same `seq`. `hash` names one entry.
- `chain_valid`: `true` when all `chain_checked` entries hold, `false` when an entry was changed, removed or cut off, and `null`
  while the server has not read the log to its end (ask again). In memory mode an entry is checked once, after it is added.
- `chain_signed`: `true` when the signed end of each chain was checked too (Redis and `RUSETECT_SIGNING_KEY`).

What the check finds and what it cannot find: [live.md](live.md), "The audit log". `GET /api/health` has `audit.stored` (the log is
kept in Redis) and `audit.unsaved` (entries that wait because Redis is down or
its record of this chain was changed).

## Memory and Redis

| | Memory | Redis (`REDIS_URL` / `KV_URL`) |
| --- | --- | --- |
| Live decisions searched | newest 20,000 of up to `RUSETECT_MAX_EVENTS` (default 100,000) | newest 200 (the feed) plus every stored live alert |
| Reason codes on live rows | SHAP and motifs | none (the bank-scale path returns none); the detail says so |
| Live alerts and their triage | this process | `live:alerts`, shared by every instance |
| Investigations | this process | `live:cases` and the `live:case_seq` counter, shared |
| `/assess` alerts, demo feed, ring cases, engine counters, drift, message history | this process | this instance |
| The audit log (reviews, triage, case work, live decisions that are not `allow`) | this process | `audit:log`, shared by every instance and kept over a restart; `live:ledger` holds live decisions only |

Known gaps: in Redis mode an approved live event older than the feed is not in search or the graph; two instances
writing the same investigation, or triaging the same alert, at the same moment keep the last write (review decisions
are compare-and-set, see above); memory mode loses everything on
restart.
