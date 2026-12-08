# Threat model

Backlog item S-06 of `docs/PRE_DOMAIN_ROADMAP.md`. This version replaces the earlier per-component STRIDE table: it
adds the route inventory, the configuration and data-store inventory, a numbered threat register with owners and test
evidence, and a reconciliation of `docs/SECURITY_REVIEW.md` findings F1 to F11 against the code.

- **Basis.** Code on branch `ccr-a05856fa-mavodd` at `eea942c` (PR #52 head, since merged to main as `4b73bc3`), read on
  29 November 2026, with the changes of PR #54 (T-02 demo ingress guard, build commit in `/api/health`, Redis URL
  check; merged to main as `2ca94e6` on 1 December 2026) noted where they apply. Line numbers refer to main at `2ca94e6` and were checked
  unchanged at `99cc2d7` (PR #53 and PR #56 merged on 2 December 2026; neither changes server source).
  The P-01 paging PR (5 December 2026) shifts lines in `lib.rs` and `review.rs`; the rows it touches (T-14, T-16, the
  `/api/v2/alerts` and `/api/v2/audit` routes) name functions instead.
  No test was run for this document; "test evidence" names a test that exists in the tree and is run by CI
  (`.github/workflows/ci.yml`), whose checks were green at `eea942c`.
- **Limits.** This is an internal review by the team that wrote the code. There has been **no external penetration
  test or independent security review** (S-08). Production could not be probed; statements about the deployed site
  come from the code and `docs/SECURITY_REVIEW.md` section 14.
- **STRIDE**: Spoofing, Tampering, Repudiation, Information disclosure, Denial of service, Elevation of privilege.
- **Severity** is the internal rating for a single-bank shadow pilot (Critical, High, Medium, Low). "As deployed"
  marks a rating driven by the current public configuration rather than by a code defect.

## 1. Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| Payment events and account state | Webhook and scoring inputs; engine state in memory or Redis | Customer financial data in a pilot |
| Alerts, evidence packs, STR drafts, cases | Review desk (memory), `live:alerts*` and case keys in Redis | Name accounts and suspicions; sharing an STR is tipping off |
| Hash-chained audit log and decision ledger | `ReviewDesk.log` (memory), `live:ledger` (Redis) | Evidence of who decided what |
| Signed verdicts and evidence packs | Ed25519 signatures (`Signer`) | Non-repudiation towards the bank |
| Consortium ledger | In process (`consortium.rs`) | Cross-bank mule flags (simulated members) |
| Message texts | Redacted before storage (`context_rules::redact`) | Customer messages, phone numbers, UPI ids |
| Duress PINs, typing profiles, authentication history | `DuressVault`, `profiles`, PRAMAAN state (memory) | Customer authentication material |
| Secrets | Environment variables (section 3) | Control every other asset |
| Model artefacts | `service/models/*` embedded in the binary | Integrity of every score |

## 2. Deployment variants, trust boundaries and data flows

| Variant | Description | Configuration | Data allowed |
|---|---|---|---|
| V1 Public demo | Vercel function `api/rusetect.rs`, same `build_app` as the binary | `RUSETECT_DEMO=1`, no analyst keys, in-memory store, ephemeral signing key, CORS `*`; the webhook and `/api/v2/payments/batch` answer `403` `demo_mode_ingress_refused` (PR #54); PR #56 keeps the compose and `run_local.ps1` paths from pinning demo mode | Synthetic only. Remaining risk (T-02): Redis is not refused in demo mode, so a Redis database or key prefix shared with a real deployment would be public |
| V2 Shadow pilot | One `rusetect-server` binary inside the bank's network (`docs/PILOT.md`) | Analyst keys and all production secrets set; memory or bank Redis | Bank data under a written agreement |
| V3 Scaled mode | API plus one `rusetect-worker` per partition on Redis (`deploy/`, `docs/live.md` section 6) | As V2, plus `REDIS_URL`, `PARTITION` | As V2 |

Trust boundaries:

| # | Boundary | Crossing | Control at the boundary |
|---|---|---|---|
| B1 | Sending system (core banking, switch, PSP) to the webhook | `POST /api/v2/events/payment` | HMAC-SHA256 over `{timestamp}.{raw body}`, 5 minute window, idempotent `event_id` |
| B2 | Analysts, channel apps and browsers to the API | every other `/api` route | `X-Analyst-Key` and role (`security::gate`), nonce on review actions, rate limit |
| B3 | Browser to the pages | `/`, `/app`, `/report`, `/docs` (`/console` and `/investigate` answer a redirect only), `/assets/*` | CSP per page, embedded asset list, security headers |
| B4 | Server to its store | Redis over `rediss://` (V2, V3) | URL with credentials in the environment; key prefix |
| B5 | Server to workers | Redis streams (V3) | Same Redis credentials; no per-worker identity |
| B6 | One bank to the consortium ledger | `/v2/consortium/*` | HMAC tokens of identifiers; Ed25519 per member (all members simulated in one process) |
| B7 | Public internet to the demo | V1 | None by design: every route is open |
| B8 | Build to runtime | Cargo dependencies, Swagger UI from jsDelivr | `Cargo.lock`, cargo audit in CI, SRI on Swagger UI |

Main data flow: sender (B1) → signature and idempotency check → engine scoring under the state lock → alert and
ledger entry (memory or Redis, B4) → analysts read and act (B2) → audit log entry → optional consortium publish (B6).
The server makes no outbound HTTP call (`docs/SECURITY_REVIEW.md` section 14, SSRF check).

## 3. Configuration and secrets (names only)

Values are never recorded here. Read sites are in `crates/rusetect-server/src` unless stated.

| Name | Kind | Read at | Effect, and behaviour when missing |
|---|---|---|---|
| `RUSETECT_ANALYST_KEYS` | Secret | `crates/rusetect/src/security.rs:63`; checked by `check_config` (`lib.rs:577`) | Keys and roles. Missing: refuses to start unless `RUSETECT_DEMO=1` |
| `RUSETECT_DEMO` | Flag | `lib.rs:530` (via `missing_production_secrets`) | Only the exact value `1` opens demo mode, and only without analyst keys. PR #56: `deploy/docker-compose.yml` takes it from the shell (`compose_api_does_not_pin_demo_mode`, `tests/api.rs`); `run_local.ps1` sets it only when neither it nor `RUSETECT_ANALYST_KEYS` is set |
| `RUSETECT_SIGNING_KEY` | Secret | `crates/rusetect/src/security.rs:237` | Ed25519 seed. Required with analyst keys; demo: ephemeral key per process. A malformed value panics at start-up |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `RUSETECT_AI_SELFHOSTED_KEY` | Secret | `crates/rusetect-ai/src/config.rs` (`Gateway::from_env`) | AI provider keys (docs/AI.md). Never shown: `Debug` and `/api/v2/ai/status` list provider names only. Missing: the AI gateway is off (`/api/v2/ai/status` says so) |
| `RUSETECT_AI_ALLOW_PII` | Config | `crates/rusetect-server/src/copilot.rs` | Providers that may see identifiers unredacted; empty by default, so the copilot redacts unless every target of its chain is listed |
| `RUSETECT_AI_SELFHOSTED_URL`, `RUSETECT_AI_ROUTES` | Config | same | Self-hosted model URL; routes per task profile. A route the registry or the keys cannot serve is dropped and listed under `errors` in `/api/v2/ai/status`; start-up goes on, so fraud scoring stays up |
| `RUSETECT_CONSORTIUM_SECRET` | Secret | `crates/rusetect/src/consortium.rs:44` | HMAC for identifiers. Required with analyst keys; demo: built-in demo secret |
| `RUSETECT_HASH_SALT` | Secret | `crates/rusetect/src/context_rules.rs:37` | Salt for hashed identifiers. Required with analyst keys; demo: published demo salt |
| `RUSETECT_WEBHOOK_SECRET` | Secret | `live.rs:1060` | Webhook HMAC key, 16+ characters. Missing or short: webhook answers `503` |
| `RUSETECT_WEBHOOK_SECRET_PREVIOUS` | Secret | `live.rs:1065` | Accepted next to the current secret during rotation; ignored if short |
| `REDIS_URL`, `KV_URL` | Secret (holds credentials) | `live.rs:452`; `bin/worker.rs:6`, `bin/replay.rs:34` | Durable store. Missing: in memory. Rejected URL: in memory with `store.note` at `eea942c`; PR #54 makes `check_config` refuse to start on a URL that does not parse or has an unsupported scheme (`bad_redis_url_refuses_start`, `tests/api.rs`). Worker and replay default to a local `redis://` URL |
| `UPSTASH_REDIS_REST_URL`, `KV_REST_API_URL` | Config | `live.rs:460` | Only produce a `store.note` telling the operator to connect the Redis URL |
| `RUSETECT_REDIS_PREFIX` | Config | `live.rs:454` | Key namespace, default prefix in code. PR #56: one database or prefix per environment, never shared between a demo and real data (`docs/live.md`); passed through by `deploy/docker-compose.yml` |
| `RUSETECT_ALERT_INDEX` | Config | `live.rs:455` | `1` enables the indexed paged alert list (PR #52); cutover in `docs/RUNBOOK.md` section 5 |
| `CORS_ORIGINS` | Config | `lib.rs:412` | Allowed origins. Missing: `*` |
| `RUSETECT_RATE_LIMIT` | Config | `lib.rs:606` | Requests per 10 s per client, default in code |
| `RUSETECT_TRUST_PROXY`, `VERCEL` | Config | `lib.rs:615` | Take the client from the right-most `X-Forwarded-For` entry |
| `RUSETECT_MAX_ACCOUNTS` | Config | `lib.rs:759` | Account state cap; new accounts refused with `503` past it |
| `RUSETECT_MAX_EVENTS` | Config | `live.rs:63` | In-memory idempotency store size; new events refused past it |
| `RUSETECT_LIVE_POOL` | Config | `live.rs:236` | Redis connection pool size |
| `RUSETECT_DRIFT_WINDOW` | Config | `crates/rusetect/src/drift.rs` | Drift window size |
| `RUSETECT_COORDINATION` | Config | `crates/rusetect/src/coordination.rs` | Coordination feature switch |
| `RUSETECT_HISTORY_GLOB` | Config | `lib.rs:1616` | Optional account history files loaded at demo reset |
| `RUSETECT_ROOT` | Config | `crates/rusetect/src/paths.rs`; set by `ensure_root` (`lib.rs:601`) | Repository or unpacked asset root |
| `HOST`, `PORT` | Config | `main.rs:12-13` | Bind address (self-host) |
| `VERCEL_GIT_COMMIT_SHA`, `GITHUB_SHA` | Build metadata | `build_commit` (`lib.rs:570`, PR #54) | Commit shown in `/api/health`, at build time then run time; missing: `unknown` |
| `PARTITION` | Config | `bin/worker.rs:7` | Worker partition |

Test-only and benchmark-only names (`UPDATE_ROUTE_TABLE`, `RUSETECT_BENCH_*`) are not read by the server.

## 4. Data stores

| Store | Contents | Bound | Durability and protection |
|---|---|---|---|
| Process memory (`AppState`, `lib.rs`) | Engine account state, review desk alerts and audit log, consortium ledger and member keys, nonce cache, rate limiter, duress vault, typing profiles, PRAMAAN history, message log, drift window, demo stream | Accounts `RUSETECT_MAX_ACCOUNTS`; desk alerts 10,000 (`review.rs:29`); consortium ledger 10,000 (`consortium.rs:17`); duress users 100,000 (`intervention.rs:122`); profiles 100,000 (`lib.rs:619`); nonce and rate maps pruned past 50,000 entries. **Audit log: no bound** (`review.rs:124`) | Lost on restart or cold start; one copy per instance |
| Redis (V2, V3) | `live:ev:{id}` idempotency (7 day TTL, `live.rs:65`), claims (60 s, `live.rs:66`), `live:ledger`, `live:alerts`, `live:alerts_rev`, `live:alerts_n`, `live:alerts_history`, `live:cases`, investigations, scale-mode account state, pair windows and streams; `ai:config` (AI routes and revision, no keys), `ai:tokens:{day}` (AI token counters) and `ai:conv:{id}` (copilot conversations: redacted messages and the placeholder map, so identifiers), `ai:run:{id}` (agentic runs: messages, placeholder map, steps and checkpoints, so identifiers) and `ai:run:{id}:lease` | Ledger `LEDGER_MAX` (`live.rs:68`); `live:alerts` and `ai:config` have no expiry; `ai:tokens:{day}` 3 days; `ai:conv:{id}` 24 hours; `ai:run:{id}` 7 days; its lease 360 s | `rediss://` on Upstash; at-rest encryption, backup and region are provider settings, unreviewed. `deploy/docker-compose.yml` runs Redis without password or TLS |
| Embedded assets | Models, pages, fixtures (`ASSETS`, `lib.rs:500`) | Fixed at build | Unpacked to a temporary folder when no repository root exists (`ensure_root`) |
| Logs (stderr) | `auth_failure_line` (key fingerprint only), `live store:` start-up line, `drift_status` | Platform retention | Not shipped to a SIEM |
| Browser `sessionStorage` | Analyst key typed into the website (`assets/js/api.js`) | Tab lifetime | Readable by script on the origin; protected by CSP |

## 5. HTTP routes

Every route of `build_app` (`crates/rusetect-server/src/lib.rs:436-521`): 64 under `/api` (two of them, `/api/v2/investigations`
and `/api/v2/ai/{*rest}`, have GET and POST; `/api/v2/ai/config` has GET and PUT) and 9 pages or files. Common to every `/api` route: the body is capped at 2 MiB (`MAX_BODY_BYTES`,
`lib.rs:644`, `413` before the handler), each string field at 5,000 characters (`validate.rs:186`), each error body at
16 KiB (`lib.rs:268`), and requests at `RUSETECT_RATE_LIMIT` per 10 s per client (`lib.rs:690`). Security headers
apply to every response (`lib.rs:669`).

"Auth" is the rule outside demo mode (`security::gate`, `security.rs:117`), as generated into
`docs/SECURITY_REVIEW.md` section 1: **public** (no key), **any** (any known key), **channel+** (channel, analyst,
supervisor), **analyst+** (analyst, supervisor), **supervisor**. In demo mode (V1) every `/api` route is open without
a key, except where the demo column says otherwise. "Lock" means the handler holds the single state lock for its
whole run (`with_state`); "heavy" means it runs under the `HEAVY_READS` concurrency bound (`lib.rs:386`).

| Method | Path | Auth | Demo mode | Input limits | State touched | HTTP test |
|---|---|---|---|---|---|---|
| GET | `/api` | public | open | none | reads health (lock) | `untested_routes_answer_over_http` |
| GET | `/api/health` | public | open; shows demo auth, ephemeral key, store kind | none | reads (lock) | `health_and_pages`, `memory_fallback_reports_not_durable`, `redis_outage_fails_closed_and_recovers` |
| POST | `/api/v2/payment` | channel+ | open | typed payment fields; new accounts capped | engine state (lock) | `single_payment`, `payment_format_and_currency_are_validated`, `future_timestamps_are_refused` |
| POST | `/api/v2/events/payment` | public; HMAC is the credential | `403` `demo_mode_ingress_refused` before any other check (PR #54, `live.rs:1059`; at `eea942c`: open, but `503` until a webhook secret is set) | signature, timestamp within 300 s (`live.rs:56`), `event_id` 1 to 128 characters, `auth` object checked | engine, desk, ledger, feed, idempotency (memory or Redis) | `valid_signature_is_accepted_and_a_replay_returns_the_stored_result`, `bad_signature_and_stale_timestamp_are_refused`, `previous_secret_is_accepted_during_rotation`, `a_claimed_event_is_a_409_with_retry_after`, `concurrent_duplicates_commit_once` (`tests/live.rs`); demo refusal `demo_mode_refuses_real_ingress_and_keeps_demo_data` (`tests/demo_ingress.rs`, PR #54) |
| GET | `/api/v2/live` | any, also in handler | open | newest 50 | reads feed (brief lock, Redis outside lock) | `valid_signature_is_accepted_and_a_replay_returns_the_stored_result`, `configured_keys_gate_reads_and_case_work_by_role` (`tests/intel_auth.rs`) |
| GET | `/api/v2/drift` | any | open | none | reads drift (lock) | `drift_sees_demo_inputs_in_distribution_and_alerts_on_a_shifted_stream` |
| POST | `/api/v2/assess` | channel+ | open | message 5,000 characters, consent flag | engine, desk, context layer (lock) | `assess_endpoint_veto_and_consent`, `oversized_strings_are_refused_before_they_reach_state`, `configured_keys_gate_reads_and_case_work_by_role` |
| GET | `/api/v2/alerts` | any, also in handler | open | `limit` 1 to 200 (default 200), `offset` ≥ 0, `q` 200 characters, sort and order enums; always one page with `next` (P-01) | reads alerts (heavy; Redis index when `RUSETECT_ALERT_INDEX=1`) | `alert_queue_searches_sorts_and_pages_on_the_server`, `alerts_and_audit_page_by_default_and_follow_next_without_gaps`, `indexed_alert_list_*` (`tests/live.rs`), `configured_keys_gate_reads_and_case_work_by_role` |
| GET | `/api/v2/alerts/summary` | any | open | none | reads desk (lock) | `lure_escalates_following_payment` |
| POST | `/api/v2/alerts/{alert_id}/review` | analyst+; role must allow the action | open; published keys let one visitor be both analysts | `X-Nonce` 8 to 128, note 500 characters | desk, audit log, consortium (Redis when configured) | `alert_review_audit_evidence`, `block_and_release_are_final`; configured keys: `configured_keys_gate_reads_and_case_work_by_role` (`tests/intel_auth.rs`) |
| GET | `/api/v2/alerts/{alert_id}/evidence` | any, also in handler | open | none | reads alert; signs pack | `alert_review_audit_evidence`, `configured_keys_gate_reads_and_case_work_by_role` (`tests/intel_auth.rs`) |
| GET | `/api/v2/alerts/{alert_id}/str` | any, also in handler | open | none | reads alert and newest 2,000 alerts | `digital_arrest_end_to_end`, `configured_keys_gate_reads_and_case_work_by_role` (`tests/intel_auth.rs`) |
| POST | `/api/v2/alerts/{alert_id}/customer` | channel+ | open | `answer` enum | alert status (lock); refused after an analyst acted | `customer_answer_cannot_overwrite_an_analyst_hold` |
| POST | `/api/v2/alerts/{alert_id}/reverify` | channel+ | open | `method` string | alert status (lock) | `reverify_and_duress_cannot_undo_analyst_decisions` |
| POST | `/api/v2/alerts/{alert_id}/triage` | analyst+ | open | `X-Nonce`; assignee 128 characters | alert workflow, audit log | `triage_and_investigations_enforce_roles_four_eyes_and_the_ledger`, `configured_keys_gate_reads_and_case_work_by_role` |
| GET | `/api/v2/investigations` | any, also in handler | open | `limit` 1 to 500 | reads cases | `triage_and_investigations_enforce_roles_four_eyes_and_the_ledger`, `configured_keys_gate_reads_and_case_work_by_role` |
| POST | `/api/v2/investigations` | analyst+ | open | `X-Nonce`; title 200 characters | cases, audit log | same two tests |
| GET | `/api/v2/investigations/{case_id}` | any, also in handler | open | none | reads case, scans audit log | `triage_and_investigations_enforce_roles_four_eyes_and_the_ledger` |
| POST | `/api/v2/investigations/{case_id}/actions` | analyst+; `reopen` supervisor; four-eyes close | open | `X-Nonce`; text limit `TEXT_MAX` | cases, audit log | `configured_keys_gate_reads_and_case_work_by_role` |
| GET | `/api/v2/investigations/{case_id}/narrative` | any, also in handler | open | none | reads case | `the_narrative_draft_is_typed_sourced_deterministic_and_decides_nothing`, `configured_keys_gate_reads_and_case_work_by_role` |
| GET | `/api/v2/dashboard` | any, also in handler | open | none | reads every alert (heavy) | `a_mule_network_is_searchable_explained_and_drawn_from_stored_payments`, `configured_keys_gate_reads_and_case_work_by_role` |
| GET | `/api/v2/transactions` | any, also in handler | open | 200 a page, bounded offset | reads every alert (heavy) | `normal_suspicious_duplicate_and_malformed_inputs`, `configured_keys_gate_reads_and_case_work_by_role` |
| GET | `/api/v2/transactions/{txn_id}` | any, also in handler | open | id length checked | reads alerts (heavy), scans audit log | `normal_suspicious_duplicate_and_malformed_inputs` |
| GET | `/api/v2/graph` | any, also in handler | open | depth 1 to 3, 300 accounts | reads every alert (heavy) | `split_payments_and_rapid_dispersal_show_as_stored`, `configured_keys_gate_reads_and_case_work_by_role` |
| GET | `/api/v2/campaigns` | any | open | none | reads newest 2,000 alerts (lock) | `untested_routes_answer_over_http`, `configured_keys_gate_reads_and_case_work_by_role` (unit test `campaigns_use_only_the_newest_alerts` covers the library) |
| POST | `/api/v2/identity/check` | channel+ | open | typed session signals | none | `duress_and_identity_endpoints` |
| POST | `/api/v2/authenticate` | channel+ | open | `check_auth_request`; `request_id` 64 characters | PRAMAAN history (lock) | `authenticate_owner_and_sim_swap`, `consortium_flag_raises_payee_risk_in_authentication` |
| POST | `/api/v2/challenge/verify` | channel+ | open | `decision_id` | pending challenge (lock); trusts caller's `passed` | `authenticate_owner_and_sim_swap` |
| POST | `/api/v2/duress/register` | channel+ | open | PINs, contact list; PBKDF2 outside the lock | duress vault; first registration per account wins | `duress_and_identity_endpoints`, `bad_list_items_cannot_blow_up_the_error_answer` |
| POST | `/api/v2/payments/confirm` | channel+ | open | PIN; PBKDF2 outside the lock; lock-out after 5 wrong PINs | duress vault, alert status | `duress_and_identity_endpoints`, `reverify_and_duress_cannot_undo_analyst_decisions` |
| POST | `/api/v2/behaviour/enrol` | channel+ | open | finite numbers; 100,000 profiles | typing profiles (lock) | `typing_check_endpoint_uses_the_verifier`, `infinite_and_unicode_inputs_are_refused_cleanly` |
| POST | `/api/v2/behaviour/check` | channel+ | open | finite numbers | reads profile (lock) | `typing_check_endpoint_uses_the_verifier` |
| GET | `/api/v2/consortium` | any | open | returns the whole ledger (10,000 entries at most) and verifies it | reads ledger (lock) | `gets_are_rate_limited_too`, `alert_review_audit_evidence` |
| POST | `/api/v2/consortium/check` | channel+ | open | identifier | reads ledger (lock) | `untested_routes_answer_over_http`, `configured_keys_gate_reads_and_case_work_by_role` |
| POST | `/api/v2/consortium/publish` | analyst+, also in handler | open; visitor may sign as any member bank | identifier, reason; ledger cap | ledger (lock) | `cross_bank_flag_reaches_the_score`, `consortium_flag_raises_payee_risk_in_authentication`; configured keys: `configured_keys_gate_reads_and_case_work_by_role` (`tests/intel_auth.rs`) |
| GET | `/api/v2/keys/public` | public | open | none | reads signer | `alert_review_audit_evidence`, `digital_arrest_end_to_end` |
| POST | `/api/v2/verify` | public | open | `signed_fields` object, signature | none | `untested_routes_answer_over_http`; browser smoke `tests/e2e/smoke.js` |
| GET | `/api/v2/demo/analysts` | public | **returns the demo keys**; `[]` outside demo | none | none | `untested_routes_answer_over_http`, `configured_keys_gate_reads_and_case_work_by_role` (`[]`) |
| GET | `/api/v2/whoami` | any, also in handler (known key even in demo) | needs a published demo key | none | none | `configured_keys_gate_reads_and_case_work_by_role`, `alert_queue_searches_sorts_and_pages_on_the_server` |
| GET | `/api/v2/fixtures/mule` | any | open | none | reads a fixture file | `untested_routes_answer_over_http`, `configured_keys_gate_reads_and_case_work_by_role` (unit test `read_json_failure_does_not_show_the_server_path`) |
| GET | `/api/v2/audit` | any, also in handler | open | `limit` 1 to 200 (default 200), `before` cursor; one page with `next` (P-01) | reads one page, verifies new entries (lock) | `alerts_and_audit_page_by_default_and_follow_next_without_gaps`, `alert_review_audit_evidence`, `memory_mode_refuses_new_events_when_its_idempotency_store_is_full`, `configured_keys_gate_reads_and_case_work_by_role` (`tests/intel_auth.rs`) |
| POST | `/api/v2/message` | channel+ | open | text 1 to 5,000 characters; regex step limit | message log, watchlist (lock) | `a_message_past_the_regex_backtracking_limit_is_answered`, `message_history_is_redacted_filtered_and_bounded` |
| GET | `/api/v2/messages` | any, also in handler | open | `limit` up to the log size, band enum | reads redacted log (lock) | `message_history_is_redacted_filtered_and_bounded`, `configured_keys_gate_reads_and_case_work_by_role` (`tests/intel_auth.rs`) |
| POST | `/api/v2/sanctions/screen` | channel+ | open | typed fields | none (lock) | `sanctions_screen_finds_variants_and_validates` |
| POST | `/api/v2/payee/check` | channel+ | open | typed fields | none (lock) | `payee_check_verdicts_and_validation` |
| GET | `/api/v2/message-model` | any | open | none | reads model metadata | `untested_routes_answer_over_http`, `configured_keys_gate_reads_and_case_work_by_role` |
| POST | `/api/v2/payments/batch` | channel+ | `403` `demo_mode_ingress_refused` (PR #54, `lib.rs:1512`; open at `eea942c`) | 20,000 items, checked before parsing (`lib.rs:1519`); account cap | engine state; **holds the lock for the whole batch** (F9) | `bad_list_items_cannot_blow_up_the_error_answer`, `oversized_body_is_refused_before_the_handler`; demo refusal `demo_mode_refuses_real_ingress_and_keeps_demo_data` (PR #54) |
| GET | `/api/v2/cases` | any, also in handler | open | `limit` 1 to 500 | reads engine cases (lock) | `untested_routes_answer_over_http`, `configured_keys_gate_reads_and_case_work_by_role` |
| POST | `/api/v2/onboard` | channel+ | open | typed application fields | none (lock) | `onboarding_gate` |
| GET | `/api/v2/model-card` | public | open | none | reads model metadata | `untested_routes_answer_over_http` |
| GET | `/api/v2/stats` | any | open | none | reads engine (lock) | `oversized_strings_are_refused_before_they_reach_state` |
| POST | `/api/v2/demo/reset` | supervisor, demo mode only; `403` `demo_route_refused` to every role outside it | open; refused `409` once a live decision exists | `warm` boolean | wipes demo state (lock) | `demo_replay`, `demo_reset_is_refused_once_live_events_exist`; refused outside demo mode: `configured_keys_gate_reads_and_case_work_by_role` (`tests/intel_auth.rs`) |
| POST | `/api/v2/demo/next` | supervisor, demo mode only; `403` `demo_route_refused` to every role outside it | open | `n` 1 to 20,000; **holds the lock** (F9) | engine, desk, drift (lock) | `demo_replay`, `demo_stream_rows_are_labelled_demonstration_data`; refused outside demo mode: `configured_keys_gate_reads_and_case_work_by_role` (`tests/intel_auth.rs`) |
| GET | `/api/v2/ai/status` | any | open | none | reads the AI gateway config (lock) and the router (breakers, latency, today's tokens, budget; Redis read when configured); names and numbers, never keys or prompt text | `ai_status_reports_the_gateway_and_never_shows_a_key` (`tests/ai.rs`), `status_never_contains_a_key`, `a_dropped_route_is_listed_and_its_task_is_not_configured` (`ai.rs`), `router_status_never_contains_a_key` (`ai_ops.rs`) |
| GET, PUT | `/api/v2/ai/config` | supervisor (gate), also in the handler so demo mode is covered too | GET: the handler still needs a supervisor key; PUT: `403 demo_route_refused` (the demo publishes its supervisor key) | PUT: `X-Nonce`; body `{revision, routes}` with unknown fields refused; every target checked against the registry and the providers with a key (`422`); `revision` compare-and-set (`409`) | AI routes in force (router, and Redis `ai:config` via a Lua compare-and-set); appends `ai_config_changed` (who, revision, diff of target names, no keys) to the ledger (lock) | `ai_config_is_for_a_supervisor_with_a_nonce_and_is_ledgered` (`tests/ai_admin.rs`, configured keys), `demo_mode_refuses_real_ingress_and_keeps_demo_data` (`tests/demo_ingress.rs`, the demo PUT), `production_gate_and_key_validation` (`security.rs`) |
| POST | `/api/v2/ai/copilot` | any (gate, a read) | open | `X-Nonce`; body with unknown fields refused, message 1 to 4000 characters; tool calls only GET on a 9-route allowlist (`check_tool`), each run in-process with the caller's key through the gate again; at most 8 tool calls, 10 model calls and 100,000 tokens a turn; tool results cut at 32 KB | provider calls through the router (accounting, budget); identifiers redacted before a provider sees them; conversation in Redis `ai:conv:{id}` or memory (24 h), owned by one analyst; appends `ai_output` (hashes and ids) to the ledger (lock) | `the_copilot_reads_through_the_gate_cites_its_sources_and_is_ledgered` (`tests/copilot.rs`), `redaction_round_trips_and_keeps_ids`, `the_dispatcher_takes_allowlisted_gets_only` (`copilot.rs`), `production_gate_and_key_validation` (`security.rs`) |
| POST, GET | `/api/v2/ai/runs`, `/api/v2/ai/runs/{run_id}` and its `advance`, `pause`, `resume`, `cancel`, `checkpoints/{checkpoint_id}/approve`, `reject` | POST: analyst or supervisor (gate, and in the handler so demo mode is covered); GET: any | open | `X-Nonce` on every POST; body `{objective, case_id?}` with unknown fields refused; one call at a time per run (lease `ai:run:{id}:lease`, `409`); the caller authenticated before the body is read; reads only GET on the copilot allowlist with the key of whoever calls `advance` (the run stores no key); the run's creator cannot approve its checkpoints (`409` `same_analyst`); at most 20 model calls, 40 tool calls and 200,000 tokens a run, 5 calls or 60 s per advance; tool results cut at 32 KB | provider calls through the router; identifiers redacted; run in Redis `ai:run:{id}` (7 days) or this instance's memory; checkpoints only marked, never executed; appends `ai_output` for the plan and the summary and `ai_run` (run, analyst, action, checkpoint ids) for create, advance, pause, resume, cancel, approve and reject (lock) | `runs_plan_read_propose_and_never_write` (`tests/runs.rs`), `payment_decisions_are_never_proposed` (`runs.rs`), `production_gate_and_key_validation` (`security.rs`) |
| GET, POST | `/api/v2/ai/{*rest}` | any (GET), channel+ (POST) | open | none | none: always `404` | `ai_status_reports_the_gateway_and_never_shows_a_key` (`tests/ai.rs`) |
| GET | `/`, `/report`, `/console`, `/investigate` | open | open | none | reads page file (the last two answer a 302 to `/app`) | `app_shell_and_assets` (`tests/assets.rs`), `health_and_pages` |
| GET | `/app` | open | open | none | reads page file | `app_shell_and_assets` |
| GET | `/assets/{*path}` | open | open | embedded names only; `..` and encoded `..` are `404` | reads embedded file | `app_shell_and_assets` |
| GET | `/favicon.svg`, `/openapi.json`, `/docs` | open | open | none | none | `pages_use_the_name_and_api_identity`, `health_and_pages`, `app_shell_and_assets` |

Tests named without a file are in `crates/rusetect-server/tests/api.rs`, `tests/intel.rs` or `tests/live.rs`;
`configured_keys_gate_reads_and_case_work_by_role` is in `tests/intel_auth.rs`. Most HTTP tests run in demo mode; the
gate itself is checked for every route and role by `route_role_table_is_current` (`tests/routes.rs`).

## 6. Threat register

| ID | Asset | Threat (STRIDE) | Mitigation in code (file:line) | Test evidence | Severity | Residual risk | Owner |
|---|---|---|---|---|---|---|---|
| T-01 | Every `/api` asset on V1 | E, I, T: public demo exposes every route and publishes the supervisor key (F8) | None in code by design; demo mode needs an explicit `RUSETECT_DEMO=1` (`lib.rs:528`) | `production_mode_requires_secrets` (`tests/api.rs`) covers the explicit flag only | High (as deployed) | Anyone can read, act, publish and reset on the demo; acceptable only while it holds synthetic data | Parth (O1 to O3) |
| T-02 | Bank data | I: demo mode accepts real-data ingress (webhook secret or Redis attached to a demo deployment) | PR #54: `refuse_in_demo` (`lib.rs:551`, called at `live.rs:1059` and `lib.rs:1512`) answers `403` `demo_mode_ingress_refused` on the webhook and `/api/v2/payments/batch` while `RUSETECT_DEMO=1`; documented in `SECURITY_REVIEW.md` section 12. PR #56: demo deployment paths no longer pin demo mode, and Redis is scoped per environment (`docs/live.md`) | `demo_mode_refuses_real_ingress_and_keeps_demo_data` (`tests/demo_ingress.rs`, PR #54); `compose_api_does_not_pin_demo_mode` (`tests/api.rs`, PR #56) | High | Status: mitigated in #54 (webhook + batch refused in demo). Remaining risk of T-02, with no technical control: the interactive routes (`/api/v2/payment`, `/assess` and the like) still store and publicly show whatever a visitor types, so the demo must never receive real data. Remaining risk of T-02: Redis is not refused in demo mode (a demo that survives cold starts needs it, `SECURITY_REVIEW.md` O3), so a Redis database or key prefix shared with a real deployment would show its accounts and amounts to anyone | Claude (code guard); Parth |
| T-03 | Configured deployment | S: server runs with demo keys or demo secrets by mistake | Fail closed: `missing_production_secrets` and `check_config` (`lib.rs:528-584`), `parse_keys` (`security.rs:40`) | `production_mode_requires_secrets` (`tests/api.rs`), `production_gate_and_key_validation` (`security.rs`) | High | Malformed `RUSETECT_SIGNING_KEY` panics at start-up rather than giving the check's message (still fails closed) | Claude |
| T-04 | API access | S, E: static analyst keys never expire, cannot be revoked without a redeploy, no SSO or MFA (S-01, S-02) | Keys of 16+ characters, constant-time lookup (`security.rs:79`), refused keys logged by fingerprint (`auth_failure_line`, `lib.rs:627`) | `key_lookup_is_exact` (`security.rs`), `auth_failure_line_never_holds_the_key` (`lib.rs`) | High (for a pilot) | A leaked key works until the environment is changed | Claude; Parth |
| T-05 | Role boundaries | E: a role acts beyond its reach | `gate` (`security.rs:117`, run on every `/api` request by `require_key`, `lib.rs:487`): demo routes supervisor only (`security.rs:123`) and, outside demo mode, refused to every role by `refuse_outside_demo` (`lib.rs:1656`, called at `lib.rs:1666` and `lib.rs:1732`, `403 demo_route_refused`), `REVIEW_ROUTES` (`security.rs:97`, checked at `security.rs:129`); `allowed` (`security.rs:138`), `require_reader` (`lib.rs:1025`), handler role checks (`lib.rs:1057`, `lib.rs:1321`), consortium bank pinned outside demo (`lib.rs:1325`), no demo keys listed outside demo (`lib.rs:1344`) | `route_role_table_is_current` (gate only); `configured_keys_gate_reads_and_case_work_by_role` (HTTP, configured keys: reads, case work, review, consortium publish, demo reset/next refused to a supervisor with the audit log unchanged, and 401 on evidence, STR, audit, messages, cases and live, G-14); `nonce_rate_limit_roles` (`security.rs`) | High | Roles are static keys (S-01, T-04). Closed: outside demo mode no role, a supervisor included, can run the demo reset or replay, so one key cannot wipe the audit chain; in demo mode the reset still refuses once live events exist (`lib.rs:1675`) | Claude |
| T-06 | Review decisions | E, R: one person approves a block alone | Two different analyst names required (`review.rs:204`); case close needs maker and checker | `alert_review_audit_evidence`, `configured_keys_gate_reads_and_case_work_by_role` | Medium | One person with two keys under different names passes (G-24); in demo the keys are published | Parth (key issuance); Claude (S-01) |
| T-07 | Review actions | R, T: captured review request replayed | `X-Nonce` 8 to 128, 10 minute memory (`security.rs:145-180`, `lib.rs:1060`) | `nonce_rate_limit_roles` (`security.rs`), `alert_review_audit_evidence` | Medium | Nonce cache per instance: a replay on another instance within 10 minutes is possible (G-09) | Claude |
| T-08 | Webhook | S, T: forged or altered event | HMAC-SHA256 checked in constant time (`live.rs:178-195`), secret 16+ characters (`live.rs:1061`) | `bad_signature_and_stale_timestamp_are_refused`, `valid_signature_is_accepted_and_a_replay_returns_the_stored_result` | High | Symmetric secret, no mTLS or sender allowlist | Claude |
| T-09 | Webhook | R, T: replayed or duplicated event | 300 s window (`live.rs:56`), idempotent `event_id` (memory; Redis 7 days, `live.rs:65`), claim with token (`live.rs:66`) | `concurrent_duplicates_commit_once`, `redis_store_commits_durably_and_dedupes_across_instances`, `a_lost_commit_reply_gives_one_decision`, `extreme_timestamps_are_refused_without_overflow` | High | Without Redis, idempotency lasts one instance's life; memory mode refuses new events when full | GPT (P-02) |
| T-10 | Audit log | T, R: insider with store write access rewrites the chain | SHA-256 chain, `verify_chain` (`review.rs:274`); Ed25519 on verdicts and packs (`security.rs:222`) | `tampering_breaks_the_chain` (`review.rs`), `signer_round_trip_and_tamper` (`security.rs`) | Medium | Chain unsigned and not anchored; recomputing every hash passes; Redis `allow` entries not chained | Claude (S-05) |
| T-11 | Signed evidence | R: old signatures unverifiable | Seeded key from `RUSETECT_SIGNING_KEY` | `production_mode_requires_secrets` | Medium | Demo key is ephemeral per process; no key IDs with overlap for rotation (S-02) | Claude |
| T-12 | Service availability | D: regex backtracking hang holding the state lock (F6) | `map_while` stops at the first error (`pyre.rs:108-120`), limit 1M steps (`pyre.rs:95`), redaction withholds unsearched text | `a_search_over_the_backtracking_limit_ends_instead_of_looping` (`pyre.rs`), `redaction_ends_and_withholds_text_it_cannot_search` (`context_rules.rs`), `a_message_past_the_regex_backtracking_limit_is_answered` (`tests/api.rs`) | High | Fixed; a pathological message still costs a bounded amount of CPU | Claude |
| T-13 | Service availability | D: error answer amplification (F7) | Batch length checked first (`lib.rs:1519`); bounded errors (`validate.rs:15-19`, `validate.rs:145`), `error_body` cap (`lib.rs:249-310`) | `bad_list_items_cannot_blow_up_the_error_answer`, `error_answers_that_echo_input_stay_under_the_byte_cap`, `errors_built_outside_the_body_reader_are_bounded_too` (`tests/api.rs`), `errors_are_bounded_while_they_are_collected` (`validate.rs`), `error_body_is_exact_at_the_cap_and_cut_one_byte_over` (`lib.rs`) | High | Fixed | Claude |
| T-14 | Service availability | D: concurrent full-store reads exhaust memory (F5) | `HEAVY_READS` semaphore, permit held through cancellation (`lib.rs:386-407`); paged list index (`RUSETECT_ALERT_INDEX`, PR #52) | `reads_that_copy_every_alert_run_at_most_heavy_reads_at_once`, `cancelled_read_holds_its_permit_until_blocking_work_finishes` (`lib.rs`), `indexed_alert_list_redis_bytes_do_not_grow_with_the_store` (`tests/live.rs`); `results/perf_f1.json` | Medium | Each heavy read still costs time in proportion to the store; the list answers one page (P-01) but cuts it from every stored alert | Claude (P-01) |
| T-15 | Service availability | D: costly requests hold the single state lock (F9) | None in code; per-client request limit (`lib.rs:669`) | `results/security_repro.json` (`batch_8000_valid_payments_state_lock`) | Medium | A few batch or `demo/next` calls stall every other request on an instance | Parth (O4); Claude (S-04) |
| T-16 | Service availability | D: audit log grows without bound; `/v2/audit` copies it and re-verifies the chain under the lock | P-01 PR: `/v2/audit` answers a page of at most 200 entries with a `before` cursor (`lib.rs` `v2_audit`); `ReviewDesk::verify_new` re-hashes only entries added since the last check (`review.rs`); every entry is kept (Parth's decision) | `alerts_and_audit_page_by_default_and_follow_next_without_gaps` (`tests/api.rs`), `verify_new_checks_new_entries_and_restarts_after_truncate_and_reset` (`review.rs`) | Medium | Memory still grows with every review and system event; `chain_valid` covers only entries added since the last check (an edit inside the checked prefix is found by the full `verify_chain`, run in tests); the transaction timeline, case view and evidence pack still scan the whole log (G-12) | Claude (P-01) |
| T-17 | Service availability | D: distributed flood; per-instance rate limit | `RateLimiter` (`security.rs:183`), client from trusted proxy only (`lib.rs:660`) | `gets_are_rate_limited_too` (`tests/api.rs`), `client_key_takes_the_rightmost_forwarded_address_only_behind_a_trusted_proxy` (`lib.rs`) | Medium | Counts requests, not cost; each instance counts separately; no WAF | Parth (O4); Claude |
| T-18 | Service availability | D: PBKDF2 per request on PIN routes (F10) | PBKDF2 outside the lock (`lib.rs:1232`, `lib.rs:1244`); 5 wrong PINs lock (`intervention.rs:127`) | `duress_pin_looks_successful_but_holds` (`intervention.rs`) | Low | CPU per call, bounded by the request limit | Parth (O4) |
| T-19 | Customer authentication material | S, T: a channel key registers a duress PIN for someone else's account first, poisons a typing profile, or reports a challenge as passed | First registration wins and is never overwritten (`intervention.rs:180`); profile cap (`lib.rs:1280`) | `duress_registration_cannot_be_overwritten_and_locks_out`, `typing_check_endpoint_uses_the_verifier` | Medium | The channel is trusted for account identity and challenge outcome; a compromised channel app defeats PRAMAAN and duress (G-16) | Claude (S-01, S-03) |
| T-20 | Alerts and decisions | T: customer path overwrites an analyst decision | `customer_may_act` (`lib.rs:1113`); duress never undoes a final decision | `customer_answer_cannot_overwrite_an_analyst_hold`, `reverify_and_duress_cannot_undo_analyst_decisions`, `block_and_release_are_final` | Medium | None known | Claude |
| T-21 | Alerts with Redis | T: two instances act on one alert at once | Revision fields on writes (PR #52); `a_bad_alert_index_does_not_commit_a_review_action` | `concurrent_reads_events_and_case_work_stay_consistent` (`tests/intel.rs`) | Medium | Review decisions are compare-and-set on the alert version (P-02 PR): `concurrent_reviews_on_two_instances_give_one_decision_in_redis`, `concurrent_reviews_at_one_version_give_one_decision_in_memory`, `a_lost_block_race_publishes_nothing_to_the_consortium`, `a_lost_race_after_a_desk_reset_does_not_panic`, `a_lost_published_write_back_still_reports_the_block` (`tests/live.rs`). A lost write-back keeps its ledger entries and appends an `alert_action_void` naming them, and the STR timeline and the case and report ledger tables label the named entries voided; a block publishes to the consortium only after its compare-and-set; any error saving the published record answers `200` with a warning, not `409`. Open: a crash between the publish and the `published` write-back leaves no record on the alert, and publish is not idempotent. Still last write wins: a review without `expected_version` (optional until S-01), triage and case tagging. Demo only: memory mode checks the version alone, and a demo reset restarts alert ids at A00001, so a version loaded before the reset can match a different alert with the same id (Redis ids are a store-wide sequence) | GPT (P-02) |
| T-22 | Durability | T, D: the store mode is misread. (1) No REDIS_URL or KV_URL: memory mode by design (`live.rs:463`), decisions lost on restart. (2) A URL that does not parse falls back to memory (`live.rs:454-458`). (3) A URL that parses but cannot connect stays Redis mode, not memory: signed ingress fails closed with 503 and Retry-After (`store_err`, `live.rs:499-501`, from `ingest_redis`, `live.rs:612`) | `store.kind`/`note`, `durable` and `ready` in `/api/health` (`live.rs:481-483`, `lib.rs:751`: `ready` is false only when a configured Redis was unreachable); PR #54: `check_config` refuses to start on case (2) | `memory_fallback_reports_not_durable`, `redis_outage_fails_closed_and_recovers` (`tests/live.rs`); `bad_redis_url_refuses_start` (`tests/api.rs`, PR #54) | Medium | Case (1): decisions lost on restart unless an operator reads `store.kind` (G-06). Case (3): no silent loss; ingress is unavailable (503) until Redis returns; the desk-chain entries of an ingest that did not commit stay, named by an `alert_action_void` (reason `ingest_not_committed`), never truncated (`an_uncommitted_ingest_is_voided_not_truncated`, `tests/live.rs`) | GPT (P-02) |
| T-23 | Store | I, T: Redis read or altered | `rediss://` on Upstash; key prefix | none | Medium | `deploy/docker-compose.yml` has no password or TLS; workers default to local `redis://` (G-08); provider settings unreviewed | Claude; Parth |
| T-24 | Tenant data | I: two banks served by one deployment read each other's data | Single tenant by design (`SECURITY_REVIEW.md` section 8; one binary per bank, `docs/PILOT.md`) | **None** | High (if multi-bank) | No tenant id anywhere; safe only while each bank has its own deployment (S-03) | Claude; Parth (deployment decision) |
| T-25 | Consortium identifiers | I: a member tests guesses of low-entropy identifiers | HMAC with `RUSETECT_CONSORTIUM_SECRET` (`consortium.rs:44`) | `publish_refuses_bad_input_and_tokens_are_per_registry` (`consortium.rs`) | Medium | Every member holds the secret; members are simulated in one process | GPT (R-04) |
| T-26 | Consortium ledger | S, T: forged or edited entry | Ed25519 per member, hash chain (`consortium.rs`) | `ledger_is_signed_chained_and_hashed`, `verify_catches_forgers_who_recompute_hashes`, `ledger_is_capped` | Medium | Member keys created at start-up; not a multi-party network | GPT (R-04) |
| T-27 | Analyst key in the browser | I, E: XSS reads the key from `sessionStorage` (F2, F3) | `APP_CSP`, `DOCS_CSP` (`lib.rs:696-711`), no inline script, Swagger UI pinned with SRI (`openapi.rs:167-176`), escaping in `util.js` | `app_shell_and_assets` (`tests/assets.rs`), smoke CSP checks (`tests/e2e/smoke.js`) | Medium | `style-src-attr 'unsafe-inline'`; Google Fonts without integrity; `innerHTML` sites reviewed by reading | Claude |
| T-28 | Server files | I: path traversal through `/assets` | Embedded name list only (`lib.rs:722-730`) | `app_shell_and_assets` (`..`, encoded `..`, unknown names) | Low | None known | Claude |
| T-29 | Server internals | I: error reveals the install path (F1) or Redis host | `read_json` returns the file name only (`lib.rs:1352`) | `read_json_failure_does_not_show_the_server_path` (`lib.rs`) | Low | Redis connection errors in a `503` can name the host | Claude |
| T-30 | API from other sites | I: cross-origin reads (F11) | Keys are headers, not cookies; CORS from `CORS_ORIGINS` (`lib.rs:412-419`) | none | Low | `*` by default | Parth (O5) |
| T-31 | Customer messages | I: identifiers stored or logged | `redact` before storage (`context_rules.rs:77`); consent gate | `redaction_removes_identifiers_and_keeps_hashes`, `no_consent_means_text_is_ignored_and_not_stored` (`context_rules.rs`), `message_history_is_redacted_filtered_and_bounded` | Medium | No retention schedule beyond the message log bound | Claude (S-05) |
| T-32 | Build and dependencies | T: vulnerable or malicious dependency | `Cargo.lock`; `cargo audit` in CI; pinned actions | CI step `cargo audit` | Medium | No SBOM, cargo-deny, provenance or repository-wide secret scan; two unmaintained crates accepted without expiry (S-07) | Claude |
| T-33 | Whole system | All: defects not found by the authors | Internal review only | none | High | No independent penetration test (S-08) | Parth |
| T-34 | AI copilot | E, I: prompt injection in stored data (case titles, notes, payment fields) steers the model to act or to leak; a model invents evidence; identifiers reach a provider | No tool writes (only allowlisted GETs and `answer`; `check_tool`, `copilot.rs`); tool calls carry the caller's own key through the gate; tool and page text only in tool results and the user message, the system prompt is a constant; statements whose sources no tool returned this turn are dropped; output made plain text; identifiers redacted unless `RUSETECT_AI_ALLOW_PII` names every target; `ai_output` ledger entry per turn | `the_copilot_reads_through_the_gate_cites_its_sources_and_is_ledgered` (`tests/copilot.rs`), `redaction_round_trips_and_keeps_ids`, `the_dispatcher_takes_allowlisted_gets_only` | Medium | The model can still misread or omit data a tool returned; redaction is rule based, so an identifier in free text that matches no rule and was never seen under an identifier key reaches the provider; read data does go to the provider | Parth |
| T-35 | AI agentic runs | E, T, R: a run escalates beyond the caller (a viewer advances it); an injected instruction makes the run write or decide a payment; one analyst both proposes (through their run) and approves; an action on a run leaves no trace; two calls work on one run at once; a run never ends or overspends | Every POST needs analyst or supervisor, checked before the body is read; each call uses the current caller's role and key, and the run stores no key; no tool writes: `propose_action` makes a checkpoint, approval only returns the request for the analyst to send, and the run's creator cannot approve (`409` `same_analyst`); every create, advance, pause, resume, cancel, approve and reject appends a hash-chained `ai_run` entry (ids only); a lease token released by compare-and-delete, with a TTL longer than the slowest advance (each model call dropped after 240 s); the token budget checked before each call against its bound, 0 usage charged at the bound; payment decisions and `approve_close` refused even as proposals (`proposal`, `runs.rs`); step, tool-call, token and per-advance limits; summary statements source-checked with the copilot's checker; `ai_output` for plan and summary | `runs_plan_read_propose_and_never_write` (`tests/runs.rs`), `payment_decisions_are_never_proposed`, `a_stale_lease_never_frees_a_new_holders`, `a_zero_usage_report_is_charged_at_the_bound` (`runs.rs`) | Medium | Any analyst or supervisor other than its creator may approve a run's checkpoints, and any may advance or cancel another analyst's run; the input bound counts bytes, so the budget is conservative; an approved proposal is still a request an analyst may send without reading; memory runs live in one instance | Parth |

### 6.1 Critical and high threats without a mitigation or without a test

No threat is rated Critical. High threats where the mitigation or the test is missing:

| ID | Missing | Next step |
|---|---|---|
| T-01 | No code mitigation (configuration only) | Parth actions O1 to O3 of `SECURITY_REVIEW.md` |
| T-02 | Code guard and test merged with PR #54 (`2ca94e6`); deployment paths and per-environment Redis scoping with PR #56 (`99cc2d7`); the interactive-route and shared-Redis residuals have no code control | Never send real data to the demo; give every demo its own Redis database or key prefix (`docs/RUNBOOK.md`, PR #54) (S-05) |
| T-04 | No expiry, revocation or SSO; tests cover lookup only | S-01, S-02 |
| T-24 | No tenant control or test | Record the single-tenant deployment decision under S-03, or build tenant ids with negative tests |
| T-33 | No independent test | S-08 |

## 7. Unreviewed or untested endpoints

Every route of `build_app` is in section 5 and in the generated role table of `docs/SECURITY_REVIEW.md` section 1, so no
route is unreviewed at the gate level. Every route has an HTTP test. The eight routes that had none (`GET /api`,
`/api/v2/campaigns`, `POST /api/v2/consortium/check`, `GET /api/v2/fixtures/mule`, `/api/v2/message-model`,
`/api/v2/model-card`, `/api/v2/cases`, `/api/v2/demo/analysts`) and `POST /api/v2/verify` are covered by
`untested_routes_answer_over_http` (`tests/api.rs`, demo mode) and `configured_keys_gate_reads_and_case_work_by_role`
(`tests/intel_auth.rs`, configured keys: the reads need a key, consortium check needs channel or above, and
`/api/v2/demo/analysts` answers `[]`) (G-13). The handler checks of review,
consortium publish and demo reset/next (refused outside demo mode, a supervisor included) are tested over HTTP with configured keys in the same test (G-14, T-05).

## 8. Reconciliation of `docs/SECURITY_REVIEW.md` F1 to F11

| # | Severity in review | Review status | Code at `2ca94e6` | Tests present | Reconciled status |
|---|---|---|---|---|---|
| F1 | Low | Fixed | `read_json` logs the path, returns the file name (`lib.rs:1352-1360`) | `read_json_failure_does_not_show_the_server_path` | Fixed and tested |
| F2 | Medium | Fixed | CSP on the four older pages, now replaced by the `/app` bundle under `APP_CSP` (the legacy pages and `LEGACY_CSP` are removed) | `app_shell_and_assets`, smoke CSP checks | Fixed and tested |
| F3 | Medium | Fixed | Swagger UI pinned with `sha384` SRI (`openapi.rs:167-176`), `DOCS_CSP` | `app_shell_and_assets` | Fixed and tested |
| F4 | Low | Fixed | Route table generated from `build_app` | `route_role_table_is_current` | Fixed and tested; the handler-check column is backed by HTTP tests with configured keys (T-05, G-14) |
| F5 | Medium | Mitigated, residual | `HEAVY_READS` (`lib.rs:386-407`); PR #52 adds the opt-in paged index | `reads_that_copy_every_alert_run_at_most_heavy_reads_at_once`, `cancelled_read_holds_its_permit_until_blocking_work_finishes`, `indexed_alert_list_redis_bytes_do_not_grow_with_the_store`; `results/perf_f1.json` | Mitigated and tested; open residual. **Stale text**: section 2 says every alert-list request copies all alerts, which no longer holds for the indexed paged list; section 13 does not mention PR #52 |
| F6 | High | Fixed | `map_while` and 1M step limit (`pyre.rs:95-120`); fail-closed redaction | three tests named in section 13, all present | Fixed and tested |
| F7 | High | Fixed | Batch length first (`lib.rs:1519`); bounded collection (`validate.rs`); `error_body` (`lib.rs:249-310`) | five tests named in section 13, all present | Fixed and tested |
| F8 | High as deployed | Open, Parth O1 to O3 | Demo mode unchanged in code by design | none applicable | Open (configuration). Live state not re-probed |
| F9 | Medium | Not fixed in code | `v2_batch` and `demo_next` still run under `with_state` (`lib.rs:1529`, `lib.rs:1734`) | `results/security_repro.json` only | Open, untested in CI |
| F10 | Low | Accepted | PBKDF2 outside the lock (`lib.rs:1232`, `lib.rs:1244`) | no test of lock independence | Accepted; no change |
| F11 | Low | Open, Parth O5 | `CORS_ORIGINS` default `*` (`lib.rs:412`) | none | Open (configuration) |

Other stale points in `docs/SECURITY_REVIEW.md`:

- Section 6: the accepted exceptions carry no expiry date. (RUSTSEC-2026-0620, fixed by the `ed25519-dalek` 3.0.0
  bump of PR #52, is recorded there by PR #54.)
- Sections 13 and 14 do not cover the unbounded audit log (T-16) or the channel-trust issues of T-19. The demo-mode
  ingress guard (T-02) is described in section 12 by PR #54.
- Section 14 named Parth's actions P1 to P5, which collided with backlog IDs P-01 to P-05 (roadmap gap G-22); they
  are now O1 to O5.
- The earlier `docs/THREAT_MODEL.md` remains accurate where it overlaps; its component table and its "Mitigated in
  phase B" table are kept in section 10, and map to the register (phase B rows: T-03, T-04, T-08, T-09, T-14, T-22 and
  T-32).

## 9. Misuse cases outside the code

- An insider with Redis or host access rewrites the audit chain and ledger (T-10): needs signed checkpoints and
  external anchoring (S-05).
- A sending system's secret leaks and an attacker injects events (T-08): needs mTLS or an allowlist at the bank edge.
- A demo visitor uploads anything resembling real data to the public demo (T-02): the site states it is synthetic;
  no technical control exists.
- Secrets are environment variables with manual rotation (`docs/RUNBOOK.md` section 4); no key store or HSM.
- No log export to a SIEM, no backup and restore test, no drilled incident response (S-09, P-04, P-05).
- No written data processing terms, retention schedule beyond the context layer's message expiry, or DPDP Act
  assessment (see `docs/OUTREACH.md` for the checklist).

For a shadow pilot the recommended deployment is the one in `docs/PILOT.md`: one binary inside the bank's network, analyst
keys and all production secrets set, no demo mode, nothing sent out.

## 10. Component summary (earlier version)

The per-component STRIDE table of the earlier version of this file, kept for readers who start from a component.
The register in section 6 is authoritative where they differ.

| Component | Threat | Control that exists | Open gap |
|---|---|---|---|
| Signed webhook (`crates/rusetect-server/src/live.rs`, `docs/live.md`) | S, T: forged or altered events | HMAC-SHA256 over `{timestamp}.{raw body}`, checked in constant time (`verify_slice`); endpoint answers `503` until `RUSETECT_WEBHOOK_SECRET` (16+ characters) is set | Symmetric secret: whoever holds it can send events. No mTLS, no sender IP allowlist |
| | R, T: replayed events | Timestamp must be within 5 minutes of the server clock; a known `event_id` returns the stored result and is not scored again (in memory per instance, with Redis for 7 days) | Without Redis, idempotency lasts only for the life of one instance |
| | E: rotation | Several comma separated `v1=` signatures accepted, and `RUSETECT_WEBHOOK_SECRET_PREVIOUS` is accepted next to the current secret during a rotation (steps in `docs/RUNBOOK.md`) | No secret is configured on the public deployment yet, so the webhook is off there |
| API keys and roles (`crates/rusetect/src/security.rs`: `parse_keys`, `gate`, `allowed`) | S, E: callers acting beyond their role | Roles `viewer`, `channel`, `analyst`, `supervisor`; GET for any role, writes need `channel`, review and consortium publish need `analyst` or `supervisor`, demo reset and replay need `supervisor`; an unlisted write route falls to the channel rule. Keys of 16+ characters, checked at start-up. Key lookup compares every configured key in constant time (`lookup` in `security.rs`). A refused key is logged with method, path, client and the first 8 hex characters of its SHA-256, never the key (`auth_failure_line` in `lib.rs`) | Keys are static strings in an environment variable: no expiry, no per-key revocation without a redeploy, no SSO or MFA. The log line goes to stderr only, not to a SIEM |
| | S: running with the demo keys by mistake | Fail closed: `check_config` (`crates/rusetect-server/src/lib.rs`) refuses to start without `RUSETECT_ANALYST_KEYS` unless `RUSETECT_DEMO=1`, and with analyst keys it also requires `RUSETECT_SIGNING_KEY`, `RUSETECT_CONSORTIUM_SECRET`, `RUSETECT_HASH_SALT` | `RUSETECT_HASH_SALT` falls back to a published demo salt when unset in demo mode (`context_rules.rs`) |
| Rate limit (`RateLimiter` in `security.rs`, `rate_limit` in `lib.rs`) | D: request floods | Per client limit, `RUSETECT_RATE_LIMIT` requests per 10 s (default in `lib.rs`); the client is the TCP peer, or the right-most `X-Forwarded-For` entry only behind a trusted proxy (`RUSETECT_TRUST_PROXY=1` or Vercel). Account state is capped (`RUSETECT_MAX_ACCOUNTS`) and refuses new accounts with `503` when full. Request bodies are capped at `MAX_BODY_BYTES` (2 MiB, `lib.rs`), answered `413` before a handler runs | Counter is in memory per instance, so on Vercel each instance counts separately and a distributed flood is not limited. No WAF rule is configured |
| Review desk, four eyes (`crates/rusetect/src/review.rs`) | E: one person blocks a customer | The model never blocks on its own; `approve_block` needs two different analysts ("four-eyes" check) | In demo mode the analyst keys are published (`DEMO_KEYS`, `/api/v2/demo/analysts`), so anyone can play both analysts |
| | R, T: replayed or denied review actions | Every action needs a fresh `X-Nonce` (`NonceCache` in `security.rs`); every event is appended to a hash-chained audit log, `verify_chain` detects an edit | The audit chain is unsigned SHA-256: someone with write access to the store can rewrite it and recompute every hash. Not anchored outside the server. With Redis, review decisions on one alert are compare-and-set on its version (a stale one gets `409 stale_alert_version` and leaves no ledger entry); triage and reviews sent without `expected_version` still keep the last write (`docs/live.md`, Limits) |
| Hash-chained decision ledger and signed verdicts (`Signer` in `security.rs`, `live.rs`) | T, R: altered or disowned decisions | Each assess result is signed with Ed25519 over canonical JSON; anyone can check it with `GET /api/v2/keys/public` and `/api/v2/verify`. Live decisions append a hash-chained ledger entry | Chained only within one instance; with Redis, entries from several instances are ordered by `event_seq` and `allow` entries are not chained (`docs/live.md`). Without `RUSETECT_SIGNING_KEY` (demo) the key is ephemeral per process, so old signatures cannot be checked after a restart |
| Consortium ledger (`crates/rusetect/src/consortium.rs`) | S, T: forged or edited mule entries | Each entry signed with Ed25519 by the publishing bank and chained to the previous hash; `verify` catches an edit even when the hashes are recomputed (unit test) | All member banks and their keys are created inside one process: a simulation of a consortium, not a multi-party network. Member keys are generated at start-up, so they do not survive a restart. Bounded, in memory |
| | I: identifiers leak between banks | Identifiers are shared only as an HMAC with `RUSETECT_CONSORTIUM_SECRET` | Every member holds the secret, so a member can test guesses of low-entropy identifiers (account numbers) offline. No legal or governance framework for sharing exists |
| Redis store (`crates/rusetect-server/src/scale/`, `docs/live.md` section 6) | I, T: store read or altered | `rediss://` (TLS) URL; keys under a prefix; nothing reported as committed when Redis is unreachable (`503` with `Retry-After`; the claim is released so the retry is processed once Redis is back); `/api/health` reports `ready` | **Upstash is not configured** on the public deployment, so decisions there are in memory and lost on a cold start. At-rest encryption, backups and region are the provider's settings, unreviewed. No backup or restore test. `live:alerts` has no expiry |
| | D: free-tier quota exhausted | Console polls every 5 s and stops while the tab is hidden; steps in `docs/RUNBOOK.md` section 2 | No alert when the daily command quota runs out; `ready` in `/api/health` tracks connection failures only, not quota errors |
| Vercel demo (`api/rusetect.rs`, `vercel.json`) | I: anything sent to it is public | Demo mode is explicit (`RUSETECT_DEMO=1`); the demo reset answers `409` once a live decision is in the ledger | **The demo is public by design**: published keys, every route open, CORS `*` by default (`CORS_ORIGINS`), the webhook and `/api/v2/payments/batch` answer `403` `demo_mode_ingress_refused` while `RUSETECT_DEMO=1`, which blocks bank feeds and bulk uploads. Remaining risk of T-02 (demo mode accepts real-data ingress), with no technical control: the interactive routes (`/api/v2/payment`, `/assess` and the like) still store and publicly show whatever a visitor types, so the demo must never receive real data. Remaining risk of T-02: Redis is not refused in demo mode (a demo that survives cold starts needs it, `SECURITY_REVIEW.md` O3), so a Redis database or key prefix shared with a real deployment would show its accounts and amounts to anyone. Never send real data to it |
| PRAMAAN account-takeover check (`crates/rusetect/src/pramaan.rs`, `/api/v2/authenticate`) | S: caller lies about device, network or behaviour signals | Signals are inputs from the bank's channel; the policy picks a step-up the likely attack cannot pass (no SMS code after a SIM swap). Remembered users, devices and IPs are bounded | Trusts the calling channel: a compromised channel app can send clean signals. Per-user history is per instance. Hindi reasons await review by a native speaker |

### 10.1 Mitigated in phase B (hardening and operations)

Gaps from the first version of this review that are now closed in code, each with a test:

| Was open | Now | Test |
|---|---|---|
| Key lookup was a map lookup, not a constant time compare | `lookup` in `crates/rusetect/src/security.rs` checks every key with `subtle::ConstantTimeEq`, no early exit | `key_lookup_is_exact` (`security.rs`) |
| Request body size relied on axum's default limit | `DefaultBodyLimit::max(MAX_BODY_BYTES)` in `build_app` (`crates/rusetect-server/src/lib.rs`) | `oversized_body_is_refused_before_the_handler` (`crates/rusetect-server/tests/api.rs`) |
| Refused API keys left no trace | `require_key` logs `auth_failure_line` (key fingerprint, never the key) in `lib.rs` | `auth_failure_line_never_holds_the_key` (`lib.rs`) |
| No dependency vulnerability scan in CI | `cargo audit` step in `.github/workflows/ci.yml` (a RustSec vulnerability fails the build) | the CI step itself |
| A 503 from the webhook gave the sender no retry hint | every `503` carries `Retry-After` (`ApiError::into_response` in `lib.rs`); retry and backoff guidance in `docs/live.md` section 4 | `redis_outage_fails_closed_and_recovers` (`tests/live.rs`) |
| Redis outage behaviour was untested end to end | the webhook fails closed while Redis is down, `/api/health` says `"ready": false`, and the refused event is committed on retry once Redis returns | `redis_outage_fails_closed_and_recovers` (`tests/live.rs`) |
| Webhook secret rotation needed the sender to switch at the same moment as the server | `RUSETECT_WEBHOOK_SECRET_PREVIOUS` is accepted next to the current secret (`events_payment` in `live.rs`) | `previous_secret_is_accepted_during_rotation` (`tests/live.rs`) |
| No incident response runbook | `docs/RUNBOOK.md`: Redis down or over quota, signature failure spike, rotation, Vercel rollback, incident checklist, log locations | none (a document) |
