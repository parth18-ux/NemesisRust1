# Workspace audit before the frontend modernisation

Read at `origin/main` = `d9c8061`. The audit reads the code only: no server, test or build was run for it. It maps each
workspace feature to the screen, the route and the test that exist today, and lists what is missing.

Closed since, by PR 1 of the plan below: the missing error boundary, the status lights without a degraded state, and loading the
demo's account history without asking first.
Closed by PR 2: gaps 1 to 5, 8, 9 (a risk range filter is still missing), 11, 12, 14, 15 and 16 (no polling). The section letters here are this audit's own; the workspace menu has none.

How to read it:

- All routes are under `/api` (`/v2/alerts` means `/api/v2/alerts`). Router: `crates/rusetect-server/src/lib.rs`.
- Screens are in `web/src/workspace/`, helpers in `web/src/lib/`. The app uses hash routes (`/app#/alerts`).
- Tests: "smoke N" is the check that starts on line N of `tests/e2e/smoke.js`; `x.test.ts` is in `web/test/`; `x.rs` is in
  `crates/rusetect-server/tests/`.
- Permissions: "read" is open in demo mode and any known key otherwise. "review" is analyst or supervisor. "write" is any
  key above viewer. Review and case writes also need a fresh `X-Nonce`.
- Data source "stored decisions" is process memory, or the Redis feed when a Redis store is configured.

| Status | Meaning |
|---|---|
| implemented | The screen and the route both exist |
| partial | Both exist, but part of the feature is missing (see Missing work) |
| experimental | Works, but only as a labelled demonstration |
| unavailable | No route, or a route with no screen |
| external | Implemented, but needs infrastructure that is not in the repo (AI provider keys, upload storage, Redis) |

Another worker is changing the case and evidence backend routes for speed. This document proposes no backend work there.

## A. Dashboard

Screen `Dashboard.tsx`, `lib/dashboard.ts`. Section link `#/dashboard`.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Totals processed | partial | KPI "scored" | `GET /v2/dashboard` `payments.scored` | engine counters, this instance | read | smoke 112, dashboard.test.ts, intel.rs | `payments.scored` mixes replay, API and webhook. The answer already has `payments.live_events` and `payments.demo_replayed`; the UI does not show the split |
| Distribution, risk bands, verify/hold/block counts | implemented | activity chart, band split, engine decisions | `/v2/dashboard?bucket=` `activity.series`, `payments.by_band`, `by_decision` | stored decisions | read | smoke 112, 2154 | none |
| Open and pending alerts | implemented | KPI, severity card | `/v2/dashboard` `alerts.*`, `/v2/alerts/summary` | review desk | read | smoke 112 | `alerts.closed` is returned and not shown |
| Confirmed fraud | unavailable | KPI says "not available" | `detection.confirmed_fraud` is always null | none | read | dashboard.test.ts | no outcome is stored: needs backend and a process |
| Scam activity | implemented | KPI, lure line | `/v2/dashboard` `messages` | lure memory, this instance | read | dashboard.test.ts | none |
| Mule and network indicators | implemented | flagged payees, ring cases, campaigns | `/v2/dashboard` `entities` | review desk, engine | read | smoke 112 | `entities.accounts_tracked` is not shown |
| Model health, drift | implemented | health card, drift card, model card | `/v2/dashboard` `health`, `/v2/drift`, `/v2/model-card` | this instance, `service/models/` | read | smoke 112, api.rs | none |
| Recent suspicious activity | partial | `AlertQueue` | `GET /v2/transactions?limit=50` | stored decisions | read | smoke 112 | **Bug.** It filters the newest 50 payments in the browser, so it says "No flagged payment is stored yet" when the newest 50 were approved. Use `GET /v2/alerts?sort=time&order=desc&limit=8` |
| Demo replay | implemented | `DemoControls`, only when `isDemo` | `/v2/demo/reset`, `/v2/demo/next`, `/v2/fixtures/mule` | synthetic rows | demo mode only, else 403 `demo_route_refused` | smoke 129, 2305, demo_ingress.rs | none |
| Demo versus real | partial | "Demo data" pill, banner when `data.kind` is `demo_stream` or `mixed` | `data.kind` from `data_kind()` in `intel.rs` | stored decisions | read | smoke 199, intel.rs | After only the mule fixture on a demo server `data.kind` is `live` (fixture rows have source `assess`; with replay rows too it is `mixed`), so no banner shows. The screen can use `session.isDemo`; the root fix is in `intel.rs` |
| Refresh | unavailable | `generated_at` caption only | | | | none | no refresh button, no polling |

## B. Transactions

Screens `Transactions.tsx`, `TransactionDetail.tsx`, `lib/transactions.ts`. Handler `intel.rs`.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Search by account, bank, band, source, typology | implemented | filter bar, kept in the URL | `GET /v2/transactions` | stored decisions | read | smoke 671, transactions.test.ts, intel.rs | exact match only; no search by transaction id |
| Amount and time ranges | implemented | min/max amount, from/to | `min_amount`, `max_amount`, `from`, `to` | same | read | smoke 671 | none |
| Payment type, currency, risk range | unavailable | none | no filter parameter | rows carry `format`, `currency`, `risk` | | none | filters need backend. A Format column needs only the frontend |
| Pagination | implemented | next and previous | `limit` (max 200), `offset` | same | read | smoke 671 | none |
| Sorting | partial | column sort of the loaded page only, and the page says so | no `sort` or `order` on this route | loaded page | read | smoke 720 | server sort needs backend, as `/v2/alerts` already has |
| Detail: score, thresholds, reasons, SHAP, motifs | implemented | detail page | `GET /v2/transactions/{id}` | stored decisions | read | smoke 704, 2289, motifs.rs | per-stage scores of a stored payment are not stored (the page says so) |
| Related accounts, beneficiary history, ledger timeline, linked alert and case | implemented | detail page | same | stored decisions, ledger | read | smoke 704, 781 | none |
| Live event context | partial | not shown | same answer has `pramaan`, `context_band`, `payment_decision`, `received_at`, `store`, `seq` | live events | read | live.rs | frontend only: show these fields when present |
| Score and Assess panel | partial | payment fields only | `POST /v2/payment`, `POST /v2/assess` | engine | write | smoke 738 | `/v2/assess` also takes `message`, `consent` and `session` (`on_call`, `screen_share`, `remote_access_app`, `sim_swap_hours`, ...); no screen can send them |
| CSV batch | implemented | upload panel | `POST /v2/payments/batch` | engine | write, refused in demo | smoke 762 | the 403 text is wrong (see Shared) |

## C. Scam intelligence

Screen `Scam.tsx`, `lib/scam.ts`.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Message check: SMS, WhatsApp, email, call | implemented | message form | `POST /v2/message` | message model and rules | write | smoke 1732, 1758, 1765, api.rs | the UI sends channel `call`, `openapi.rs` documents `call_transcript`; the server does not check it |
| Workflow, tactics, entities, UPI ids, reasons | implemented | result card | same: `workflow`, `tactics`, `hard_signals`, `key_phrases`, `entities.upi_ids` | same | write | smoke 1732 | none |
| History, search, filter | partial | table with text search and band | `GET /v2/messages` `q`, `band`, `limit` | last 200, in memory, per instance, redacted | read | smoke 1782, api.rs | returned `channel`, `tactics`, `hard_signals`, `key_phrases`, `entity_counts`, `alert_reason` are not shown; no row detail; the page asks for 50 with no "more" |
| Payment alerts raised by a message | implemented | list, demo payments | `GET /v2/alerts`, `lure` fields | review desk | read | smoke 1747, 1792 | the alert does not say which message raised it: needs backend |
| Campaigns | partial | campaign list | `GET /v2/campaigns` | newest alerts | read | api.rs | `alerts` is returned, so "open an investigation" is possible with the existing `POST /v2/investigations`; no link from a payee to the network view |
| Sanctions, payee check, consortium | implemented | three cards | `/v2/sanctions/screen`, `/v2/payee/check`, `/v2/consortium`, `/check`, `/publish` | lists in the repo, shared ledger | write; publish needs review | smoke 1820, 1841, 1857 | none |
| Synthetic label per message | unavailable | section pill only | no field on a message | | | none | needs backend |

## D. Behaviour and identity

Screen `Behaviour.tsx`, `lib/behaviour.ts`. The whole section is a consent-based demonstration.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Keystroke enrol and check | experimental | typing form, synthetic owner and impostor | `/v2/behaviour/enrol`, `/v2/behaviour/check` | profiles in memory | write | smoke 1881, behaviour.test.ts, api.rs | no list or history route |
| Session signals | experimental | table built from alerts | `GET /v2/alerts` `assessed` | review desk | read | behaviour.test.ts | the table loads every page of alerts, which is heavy |
| Remote access, screen share, SIM swap | partial | shown when an alert has them; PRAMAAN form has call, share and SIM | `/v2/assess` `session` | request | write | smoke 1905 | remote access can be shown but never entered (see B, Assess) |
| Identity check | experimental | form | `POST /v2/identity/check` | request | write | smoke 1905 | none |
| PRAMAAN authenticate, challenge | experimental | form | `/v2/authenticate`, `/v2/challenge/verify` | memory | write | smoke 1905, api.rs | the answer's `payee_flagged_by_consortium` is not shown |
| Duress PIN | experimental | register and confirm | `/v2/duress/register`, `/v2/payments/confirm` | memory | write | smoke 1905, api.rs | the optional `alert_id` is never sent, so the demo never puts an alert into `duress_hold` |
| Onboarding | implemented | sample application | `POST /v2/onboard` | L0 model | write | smoke 1938 | none |
| Mouse dynamics | unavailable | the page says so | none; module `crates/rusetect/src/mouse_dynamics.rs` | | | smoke 1954 | no route, by decision (`WEBSITE_IMPLEMENTATION_MAP.md` 3f) |

## E. Network

Screen `Network.tsx`, `lib/network.ts`, Cytoscape loaded on demand from `service/static/assets/vendor`.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Account and bank nodes, edges | implemented | graph | `GET /v2/graph` | stored decisions | read | smoke 260, 799, network.test.ts | none |
| Direction, amount, time, risk, relation filters | implemented | filter bar | time is on the server; the rest in the browser | same | read | smoke 302, 330 | no maximum amount |
| Depth, search | implemented | depth 1 to 3, search | `depth`, `account` | same | read | smoke 278, 318 | none |
| Node, edge and linked transaction detail | implemented | side panel | `/v2/graph`, `/v2/transactions/{id}` | same | read | smoke 278, 289, 353 | none |
| Mule rings | implemented | ring list and drawing | `GET /v2/cases` | engine ring linker | read | smoke 364 | campaigns are not drawn |
| Expand, collapse | partial | expand by one hop | `/v2/graph` | same | read | smoke 318 | no collapse or undo. **Bug:** `merge()` keeps the first answer's meta, so `truncated` from an expansion is lost |
| Zoom, fit | implemented | buttons | | | | smoke 2154 | none |
| Limits | partial | limits note | `limit` (default 100, max 300) | same | read | intel.rs | `limit` cannot be changed on the page |
| Missing relations statement | implemented | note | `not_available`: devices, customers, merchants | | read | intel.rs | those relations are not in the stored data |

## F. Alerts

Screens `Alerts.tsx`, `AlertDrawer.tsx`, `lib/alerts.ts`.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Search, band, status, state, priority, assignee | partial | filter bar | `GET /v2/alerts` | review desk | read | smoke 404, api.rs | `STATUSES` lacks `cooling_off`, `stopped_by_customer`, `customer_reverified`, `duress_hold`; the `demo` parameter is not offered; filters are not in the URL |
| Sorting, pagination | implemented | columns, Load more | `sort`, `order`, `limit`, `offset` | same | read | smoke 431, 584 | none |
| Drawer: reasons, sources, transactions, history | implemented | drawer with deep link | alert, `/v2/alerts/{id}/evidence` | review desk, ledger | read | smoke 465, 477 | none |
| Investigation link in the drawer | partial | link or "Open investigation" | `GET /v2/investigations` | cases | read | smoke 808 | **Bug.** The drawer uses `inCase()`, a map of open cases from the first 100, not the alert's own `case_id`. For a closed or older case it offers "Open investigation", and the server answers 409. `toRow` already falls back to `case_id`; the drawer should use it |
| Create investigation | partial | dialog | `POST /v2/investigations` | cases | review | smoke 640 | **Bug.** Summary allows 2000 characters, the server 1000 (`TEXT_MAX` in `workflow.rs`), so a long one is a 422. `assignee` and `sla_hours` are accepted and not offered. The text "one open investigation at a time" is wrong: closing does not free the alert |
| Review, stale 409, nonce, role explanations | implemented | drawer buttons, `reviewGate` | `POST /v2/alerts/{id}/review` with `expected_version` | review desk | review | smoke 485, 497, 534, 601, alerts.test.ts, live.rs | none |
| Triage | implemented | drawer form | `POST /v2/alerts/{id}/triage` | review desk | review | smoke 511 | no bulk triage; `workflow.sla_due` has no column |

## G. Investigations

Screens `Investigations.tsx`, `Case.tsx`, `lib/cases.ts`. Backend routes here are being changed by another worker.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| List, tabs, SLA | partial | tabs, SLA pills | `GET /v2/investigations` | cases | read | smoke 1493, cases.test.ts | no search, no "mine" view although the server filters by `assignee`, `status` and `priority`; loads 500 at once |
| Overview, alerts, payments, linked accounts | implemented | case page | `GET /v2/investigations/{id}` | cases, review desk | read | smoke 824 | add-alert lists offer only the first 200 alerts |
| Timeline, audit trail | implemented | merged timeline, chain state | same, `/v2/audit` | ledger | read | smoke 824, 1578 | none |
| Network evidence | partial | links to the network view | `/v2/graph` | stored decisions | read | smoke 824 | no graph on the case page; the graph is in the case report |
| Scam messages, behavioural evidence | unavailable | not shown | `GET /v2/alerts/{id}/evidence` has `alert.assessed` | review desk | read | none | frontend only: the case answer lacks `assessed`, but the evidence route, or `GET /v2/alerts?q={case_id}`, returns it |
| Notes, assignment, status, SLA, closure by two people | implemented | actions panel | `POST /v2/investigations/{id}/actions` | cases | review; reopen is supervisor | smoke 849, 867, 893, intel.rs | after a rejection `closure.rejected_by` is not shown |
| Attachments | external | evidence card | see J | upload store | see J | smoke 1187, 1200 | see J |
| Narrative, AI drafts, report, cross links | implemented | panels and links | `/narrative`, `/v2/ai/reports` | template, AI provider | read; reports need review | smoke 1511, 1529, 1543 | AI drafts need a provider |

## H. Copilot

Screens `Copilot.tsx` (dock, Ctrl+Shift+K), `Assistant.tsx`; `lib/copilot.ts`, `lib/sse.ts`.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Ask, stream, typed statements, stop, not configured | external | dock | `POST /v2/ai/copilot` | AI provider, read tools | read | smoke 921, 952, copilot.test.ts, copilot.rs, copilot_busy.rs | the conversation is lost on reload; the network, scam and behaviour pages give no context |
| Citations | partial | numbered links | statement `sources` | | | copilot.test.ts | **Bug.** Ledger links use `focus=ledger-<seq>`; the rows are `ledger-<seq>-<hash8>`, and `focusKey` (`Assistant.tsx`) needs an exact match. The case opens but the row is not found. `AiReport.tsx` has the same links |
| Intelligence query | unavailable | none | `POST /v2/ai/intel/query` | AI provider, read plan | read | intel_query.rs | no screen |

## I. Agent runs

Screen `AgentRun.tsx`, `lib/runs.ts`. Needs an AI provider.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Create, plan, steps, model used, sources | external | run page | `POST /v2/ai/runs`, `GET /v2/ai/runs/{id}` | Redis or memory | create needs review | smoke 999, 1014, 1030, runs.test.ts, runs.rs | none |
| Advance, pause, resume, cancel | external | buttons, auto-advance | `/advance`, `/pause`, `/resume`, `/cancel` | same | review | smoke 1030 | none |
| Checkpoints and approval | external | approve, reject, perform | `/checkpoints/{id}/approve`, `/reject`, `/performed` | same | review, not the same analyst | smoke 1030 | none |
| Audit records | external | ledger numbers | `ai_run` ledger entries | ledger | read | runs.rs | none |
| List of runs | unavailable | a run is found only by its URL | no list route | | | none | needs backend |

## J. Evidence files

Screen `EvidenceFiles.tsx` on the case page, `lib/evidenceFiles.ts`. Backend routes here are being changed by another worker.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Upload, whole or in 4 MB parts | external | file picker, progress | `POST /v2/evidence/uploads`, `/{sha256}/parts/{n}`, `/complete` | filesystem 8 MB, Redis 4 MB, R2 25 MB | review | smoke 1200, evidenceFiles.test.ts, evidence.rs, evidence_r2.rs | none |
| Metadata, hash, case link, expiry | external | file list | `GET /v2/evidence/uploads?case_id=` | upload store | read | smoke 1200 | none |
| Download with hash check, delete | external | buttons | `/{sha256}/content` with `Range`, `DELETE` | upload store | review; delete is supervisor | smoke 1200 | none |
| AI extraction and quote check | external | extract form | `POST /v2/ai/evidence/{sha256}/extract` | AI provider, off unless `RUSETECT_AI_EVIDENCE_UPLOADS=1` | review | smoke 1200, evidence.rs | none |
| Configuration states | implemented | "not configured" text, limit | list answer `configured`, `limit_bytes`, `ai_extraction` | | read | smoke 1187 | known only through a case; no global status route |
| Audit | implemented | case timeline | `evidence_upload`, `evidence_delete` ledger entries | ledger | read | evidence.rs | none |

## K. Reports and STR drafts

Screens `Reports.tsx`, `CaseReport.tsx`, `StrDraft.tsx`, `AiReport.tsx`; `lib/reports.ts`, `lib/aiReports.ts`.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Template STR draft, JSON, print | implemented | `/reports/str/{alert}` | `GET /v2/alerts/{id}/str` | review desk | read | smoke 1686, 1701 | the list has only the first 200 alerts |
| Case report, JSON, print | implemented | `/reports/{case}` | case, evidence and graph routes | mixed | read | smoke 1606, 1627, 1642 | none |
| Signed pack, key, verify | implemented | overview cards | `/v2/keys/public`, `/v2/verify` | signer | open | smoke 1653, 1671 | none |
| AI report: types, sources, provenance, contradictions, missing information, edits, two-person approval, reject, JSON and Markdown export | external | `/reports/{case}?ai={id}` | `/v2/ai/reports*` | AI provider, Redis or memory | review | smoke 1276, 1334, 1412, reports.rs | the ledger link bug in H; no list of drafts waiting for approval across cases (the list route requires `case_id`): needs backend |
| Audit trail | partial | latest 10 entries | `GET /v2/audit` `limit`, `before`, `next`, `total`, `chain_valid`, `chain_checked` | ledger | read | smoke 1653, api.rs, live.rs | a full audit page is frontend only: `pages("/v2/audit")` in `lib/api.ts` already pages it |

## L. Operations

Screen `Operations.tsx`, section link `#/pilot`; `lib/ops.ts`, `lib/opsFacts.ts`.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Health, ready, model hashes, signing | implemented | health card | `GET /health` | this instance | open | smoke 163 | none |
| Redis and durable storage | implemented | store card and row | `/health` and `/v2/live` `store.kind`, `durable` | this instance | open | smoke 163 | `store.reachable` (used only for the dashboard health card) and `store.note` are not shown here |
| Audit log storage and unsaved entries | unavailable | not shown anywhere | `/health` returns `audit.stored` and `audit.unsaved` | this instance | open | live.rs | frontend only: also absent from the `Health` type in `lib/session.ts` |
| Drift, shadow review, latency, alert volume | implemented | cards | `/v2/drift`, `/v2/live?action=shadow_review`, `/v2/dashboard?bucket=day` | this instance or Redis | read | smoke 163, ops.test.ts | none |
| Rehearsals, audit exceptions | implemented | cards | files in `results/` at build time | files | open | smoke 217, 244 | none |
| AI provider configuration | implemented | section M only | `GET /v2/ai/status` | AI gateway | read | smoke 1131 | no card here |
| Upload storage configuration | unavailable | none | none | | | none | needs backend |
| Request rates, 429 counts, recent failures, worker health | unavailable | none | none | | | none | needs backend and external monitoring |
| Refresh | unavailable | loads once | | | | none | no refresh or polling on an operations page |

## M. AI administration

Screen `AiSettings.tsx`, section link `#/ai-settings`; `lib/aiAdmin.ts`.

| Feature | Status | Existing UI | Backend route | Data source | Permissions | Tests | Missing work |
|---|---|---|---|---|---|---|---|
| Providers, registry, capability matrix, breakers, latency, tokens, budget | implemented | cards | `GET /v2/ai/status` | AI gateway | read | smoke 1131, ai.rs | none |
| Routes by task and fallback order | implemented | comma lists | `GET` and `PUT /v2/ai/config` | Redis or memory | supervisor | aiAdmin.test.ts, ai_admin.rs | a picker from the registry would prevent typing errors |
| Revision, supervisor only, errors | implemented | 409, 403 and demo messages | `revision` | same | supervisor, refused in demo | smoke 1131 | none |

## Shared behaviour

| Topic | Status | What exists | Missing work |
|---|---|---|---|
| 401, 409, 422, 429, network | implemented | `ApiError.kind` and `explain` in `lib/api.ts`; pages show `explain` | none |
| 403 | partial | `role` or `demoRefused` | **Bug.** The code `demo_mode_ingress_refused` has no kind, so a batch upload on a demo says "Not allowed for this role ... need an analyst or supervisor key" |
| 413, 503 | partial | evidence, copilot, runs, AI reports and AI settings have their own text | elsewhere the text is "Request failed with 503". Example: `/v2/drift` without its reference file, or a Redis outage |
| Global search | partial | top bar searches payments by exact account | alert ids, `INV-` ids and payment ids are not recognised, though `/v2/alerts?q=` finds alert and case ids |
| Lazy loading | unavailable | one bundle; only Cytoscape loads on demand | `vite.config.ts` builds one chunk because the server embeds files by name (`ASSETS` in `lib.rs`). Splitting needs both changed |
| Error boundary | unavailable | none in `web/src` | one render error blanks the workspace: frontend only |
| Polling, cancelled requests | unavailable | auto-advance of a run and the demo replay only; only the copilot aborts a request | frontend only |
| Accessibility | implemented | skip link, focus moves, drawer focus trap, live regions, text form of the graph | keep smoke 2004, 2052 and 2085 passing. The app CSP allows no inline style |
| Demo or production | partial | "Demo data" pill, per-alert demo label | nothing says positively that a server is not a demo; `/health` `auth` and `/v2/whoami` `demo_mode` both know |

## Routes without a screen

| Route | Note |
|---|---|
| `POST /v2/ai/intel/query` | Finished backend with tests, no screen |
| `POST /v2/alerts/{id}/customer`, `POST /v2/alerts/{id}/reverify` | Customer channel. They set statuses the alert filter does not list |
| `GET /v2/evidence/uploads/{sha256}` | The list returns the same data |
| `POST /v2/events/payment` | Signed webhook for a bank's system: no screen by design |

Every other route on the audit's list has a screen: `/health`, `/v2/payment`, `/v2/payments/batch`, `/v2/assess`,
`/v2/dashboard`, `/v2/stats`, `/v2/transactions`, `/v2/alerts`, `/v2/alerts/summary`, `/v2/graph`, `/v2/message`,
`/v2/messages`, `/v2/behaviour/*`, `/v2/identity/check`, `/v2/authenticate`, `/v2/challenge/verify`,
`/v2/duress/register`, `/v2/onboard`, `/v2/live`, `/v2/drift`, `/v2/model-card`, `/v2/sanctions/screen`,
`/v2/payee/check`, `/v2/investigations/*`, `/v2/audit`, `/v2/ai/status`, `/v2/ai/config`, `/v2/ai/copilot`,
`/v2/ai/runs*` and `/v2/ai/reports*`.

## Genuine gaps, ranked by value to an analyst

Sizes: S is under half a day, M one to two days, L more. Files are under `web/src/` unless a path is given.

| # | Gap | Where the work is | Files | Size |
|---|---|---|---|---|
| 1 | Dashboard "Recent suspicious activity" can say nothing is flagged when flagged payments exist | frontend | `workspace/Dashboard.tsx` | S |
| 2 | Ledger citations open the case but never find the row | frontend | `workspace/Assistant.tsx` (`focusKey`: accept `ledger-<seq>-` as a prefix) | S |
| 3 | Alert drawer offers a new investigation for an alert that has one | frontend | `workspace/Alerts.tsx` (`inCase`), `workspace/AlertDrawer.tsx` (use `case_id`), wording also in `workspace/Investigations.tsx` | S |
| 4 | Unsaved audit entries are invisible (`audit.stored`, `audit.unsaved`) | frontend | `lib/session.ts`, `workspace/Operations.tsx` | S |
| 5 | Wrong or generic text for `demo_mode_ingress_refused`, 413 and 503; summary limit 2000 against 1000 | frontend | `lib/api.ts`, `workspace/Alerts.tsx`, `workspace/Investigations.tsx` | S |
| 6 | Global search does not find alerts, cases or payments by id | frontend | `workspace/Workspace.tsx` | M |
| 7 | The case page hides the scam message, session signals and identity evidence | frontend | `workspace/Case.tsx`, `lib/cases.ts` | M |
| 8 | Alert filters: missing statuses, not in the URL, no SLA column, no demo filter | frontend | `workspace/Alerts.tsx`, `lib/alerts.ts` | M |
| 9 | Transactions: server sort, format, currency and risk filters | needs backend | `crates/rusetect-server/src/intel.rs`, `openapi.rs`, `docs/API.md`, `workspace/Transactions.tsx`, `lib/transactions.ts` | M |
| 10 | Full audit trail page | frontend | `workspace/Reports.tsx` | M |
| 11 | Demo and live counts are mixed; `data.kind` says `live` for fixture rows on a demo | frontend, root fix in `intel.rs` | `workspace/Dashboard.tsx`, `workspace/Transactions.tsx` | S |
| 12 | Transaction detail hides `pramaan`, `context_band`, `payment_decision`, `received_at` | frontend | `workspace/TransactionDetail.tsx` | S |
| 13 | Scam history detail; campaign to investigation | frontend | `workspace/Scam.tsx`, `lib/scam.ts` | M |
| 14 | Assess form cannot send `message`, `consent` or `session` | frontend | `workspace/Transactions.tsx`, `lib/transactions.ts` | M |
| 15 | Cases: search, "mine", `assignee` and `sla_hours` at creation | frontend | `workspace/Investigations.tsx`, `workspace/Alerts.tsx`, `lib/cases.ts` | M |
| 16 | Error boundary, refresh and light polling | frontend | `workspace/Workspace.tsx`, `workspace/Dashboard.tsx`, `workspace/Operations.tsx` | M |
| 17 | Network: collapse an expansion, keep `truncated` | frontend | `workspace/Network.tsx`, `lib/network.ts` | M |
| 18 | Screen for the intelligence query | frontend, needs an AI provider | `workspace/Assistant.tsx`, new helper in `lib/` | M |
| 19 | Loading sections on demand | needs backend | `web/vite.config.ts`, `workspace/sections.ts`, `crates/rusetect-server/src/lib.rs` (`ASSETS`) | M |
| 20 | List of agent runs; approvals waiting across cases; message to alert link | needs backend | `crates/rusetect-server/src/runs.rs`, `reports.rs`, `lib.rs` | M each |
| 21 | Request rates, 429 counts, worker health, upload storage status | needs backend | `crates/rusetect-server/src/lib.rs`, `workspace/Operations.tsx` | L |

## Implementation plan

Each step is one pull request, reviewed on its own and merged only with the owner's approval.

| PR | Scope | Backend change |
|---|---|---|
| 1 | Shell, one design system for `/app`, `/` and `/report`, four-state status lights, sources toggle, phone menu, loading, error and empty states, error boundary, drawer with the decision always in view | none |
| 2 | Dashboard, alerts, transactions, investigations list: the flagged queue read from the alert routes, live and replayed counts kept apart, shareable alert filters, SLA column, plain error texts, more assess signals | `/v2/transactions` sort and filters |
| 3 | Scam, behaviour, network and the case page: scam and session evidence on a case, message detail, campaign to investigation, collapse in the graph | none planned |
| 4 | Copilot, agent runs, evidence files, AI reports, a full audit trail page | none planned |
| 5 | Operations and AI settings, script split by section, compressed assets | `ASSETS` and compression in `crates/rusetect-server/src/lib.rs` |
| 6 | Accessibility, checks with configured analyst roles, documentation, new screenshots in `docs/screenshots`, check of the Vercel deployment | none |
