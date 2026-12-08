# AI gateway

## 1. Foundation (AI-01)

The AI gateway lets RuseTect call language models from more than one provider through one interface. AI-01 lays the
foundation only: no provider adapter, router or streaming endpoint exists yet, and nothing sends a request to any
provider. The adapters arrived in AI-02 (section 2), the router, fallback, accounting, budget and admin configuration in
AI-03 (section 3) and the first task endpoint, the copilot, in AI-04 (section 4).

### Architecture

| Part | Where | What it does |
|---|---|---|
| `Provider` trait and chat types | `crates/rusetect-ai/src/provider.rs` | `id`, `complete` (a boxed future) and `stream` (a boxed stream of `Delta`); object safe, so a router holds `Arc<dyn Provider>`. `ChatReq` is provider neutral: the model, messages made of parts (`text`, `tool_call`, `tool_result`, `attachment_ref`, `opaque`), tools, `tool_choice`, an optional JSON schema and `max_tokens`. `ChatResp` adds the stop reason (`stop`) and `usage`. `Delta` is text, a tool-input JSON fragment, a finished part, usage, or end of stream. Failures are typed `AiError`: `RateLimited`, `Unavailable`, `Refused`, `BadRequest`, `Auth`, `Timeout`. Enums that will grow are `#[non_exhaustive]`, and `ChatReq`/`ChatResp` derive `Default`, so later fields do not break callers |
| Capability registry | `crates/rusetect-ai/models.json`, `src/registry.rs` | One entry per model: `{provider, model, caps, context, max_out}`, with `caps` = `stream`, `structured`, `tools`, `forced_tool_choice`, `image`, `pdf`, `citations`. Compiled into the binary |
| Task profiles | `src/registry.rs` (`Profile::required`) | `reasoning` (stream, tools), `investigation` (tools, structured, citations), `fast` (stream), `multimodal` (image, pdf), `verify` (structured) |
| Configuration | `src/config.rs` (`Gateway::from_env`) | Keys and routes from the environment, checked against the registry at start-up |
| Server | `crates/rusetect-server/src/ai.rs` | `AppState.ai: Option<Gateway>`; `GET /api/v2/ai/status`; `route` (the `503` a task handler gives); `POST /api/v2/ai/copilot` (section 4); every other `/api/v2/ai/*` path is `404` |
| Test double | `src/mock.rs` (`MockProvider`, this crate's tests and the `mock` feature, which the server enables for its tests only) | A queue of scripted answers or errors (the last repeats), streamed with a fixed usage; records every request it receives |

### Environment variables

| Variable | Meaning |
|---|---|
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | Provider keys. Read only from the environment, never from a file or request |
| `RUSETECT_AI_SELFHOSTED_URL`, `RUSETECT_AI_SELFHOSTED_KEY` | A self-hosted model server; the URL turns the `selfhosted` provider on, the key is optional. The URL must be `https`; plain `http` is accepted only for `localhost`, `127.0.0.0/8` or `::1`. Any other URL leaves `selfhosted` off and is listed under `errors` (the URL itself is never shown) |
| `RUSETECT_AI_ROUTES` | JSON object, task profile to a list of `provider:model`, e.g. `{"reasoning": ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5-5"], "fast": ["anthropic:claude-haiku-5-5"]}`. List order is the fallback chain |

Blank values count as unset. A bad AI route never stops the server, because that would also stop fraud scoring.
At start-up a route is dropped when its profile is unknown, its list is empty, a target is not `provider:model`, a
model is missing from the registry or lacks a capability its profile needs, or a provider has no key (one bad target
drops the whole chain). If `RUSETECT_AI_ROUTES` is not a JSON object, every route is dropped. Each dropped route
prints one stderr line and is listed under `errors` in `/api/v2/ai/status` (profile and target names only, never a
key); its task then answers `503 {"ai":"not_configured"}`. With no provider key at all the gateway is off and routes
are not checked; a refused self-hosted URL alone keeps it on, with no provider, so that its error is listed.

### Not configured is the default

With no provider key (and no self-hosted URL) the gateway is off: `AppState.ai` is `None`,
`GET /api/v2/ai/status` reports `"configured": false`, and the copilot answers `503 {"ai":"not_configured"}`, as it
does while its profile has no working route (`a_dropped_route_is_listed_and_its_task_is_not_configured`). Every other
`/api/v2/ai/*` path is `404`, configured or not.
`/api/v2/ai/status` goes through the normal key gate (any role outside demo mode) and lists provider names, routes,
profile requirements and the registry. It never shows a key or the self-hosted URL, and `Gateway`'s `Debug` hides keys
too (`status_never_contains_a_key`).

### Capability honesty

Each registry entry states what the model really accepts, taken from the provider's documentation, and a route is
checked against its profile before the server starts. A route to a model that lacks a required capability is refused
with a typed error (`RouteError::MissingCaps`, to be answered with `422` once requests are routed); the gateway never
silently drops a feature the caller asked for. For example, `forced_tool_choice` is `false` for Claude Opus 5.5 and
Claude Sonnet 5.5, which return `400` for a forced `tool_choice`, and `true` for Claude Haiku 5.5. No current profile
requires it, so callers that need a specific tool use automatic tool choice with strict schemas instead.

### Provider-specific blocks

Some providers need a block sent back unchanged on the next turn: Claude Opus 5.5 returns thinking blocks that must
be replayed as received. An adapter keeps such a block as `Part::Opaque { provider, data }`, and before a request goes
to a provider the router calls `ChatReq::drop_opaque_except(provider)`, so another provider never receives it.
Between models of one provider the blocks stay: the provider's API decides which ones the new model can read.

### Adding a model (OpenAI, Gemini or self-hosted)

The registry holds only the three Anthropic models for now; OpenAI and Gemini model ids are chosen later. The registry
is compiled in, so a model is declared in `models.json`, not at run time. This includes a self-hosted model: a route to
`selfhosted:<model>` with no `selfhosted` registry entry is dropped as an unknown model. To add one:

1. Add an entry to `crates/rusetect-ai/models.json` with `provider` (`openai`, `gemini` or `selfhosted`), the exact
   model id, every `caps` field (a missing or misspelt field fails to load), `context` and `max_out`, all taken from
   the provider's documentation.
2. Extend `embedded_registry_loads_with_the_anthropic_models` (`src/registry.rs`) with the new id.
3. Set the provider's key (self-hosted: `RUSETECT_AI_SELFHOSTED_URL`, optionally `RUSETECT_AI_SELFHOSTED_KEY`), rebuild,
   and reference the model as `provider:model` in `RUSETECT_AI_ROUTES`.

A self-hosted entry, for example (state only what the server really supports):

```json
{"provider": "selfhosted", "model": "llama-4-70b",
 "caps": {"stream": true, "structured": false, "tools": true, "forced_tool_choice": true, "image": false, "pdf": false, "citations": false},
 "context": 128000, "max_out": 8192}
```

## 2. Provider adapters (AI-02)

Three adapters implement `Provider` over raw HTTP (`reqwest` with rustls, no provider SDK). `Gateway` builds one for
each provider whose key is set (self-hosted: whose URL is set), sharing the HTTP clients; `Gateway::provider(name)`
returns it. Nothing routes requests to them yet: the router and fallback chain are AI-03, so no request leaves the
server in this change.

| Adapter | File | Endpoint | Serves |
|---|---|---|---|
| Anthropic | `src/anthropic.rs` | `POST https://api.anthropic.com/v1/messages`, headers `x-api-key` and `anthropic-version: 2026-10-21` (pinned) | `anthropic` |
| OpenAI-compatible | `src/openai_compat.rs` | `POST {base}/chat/completions`, `Authorization: Bearer` (left out when the key is empty) | `openai` (`https://api.openai.com/v1`) and `selfhosted` (`RUSETECT_AI_SELFHOSTED_URL`, which should end in `/v1`) |
| Gemini | `src/gemini.rs` | `POST {base}/models/{model}:generateContent` and `:streamGenerateContent?alt=sse`, header `x-goog-api-key` | `gemini` (`https://generativelanguage.googleapis.com/v1beta`) |

Each adapter maps the neutral `ChatReq` to the provider's JSON and back, completes or streams (SSE, parsed by the
small parser in `src/http.rs`), and maps failures to `AiError`: `429` is `RateLimited`, `5xx` (Anthropic's `529`
included) is `Unavailable`, both with the `retry-after` delay when the provider sends one in seconds; `401`/`403` is
`Auth`; other `4xx` is `BadRequest`; a timeout is `Timeout`; a connection failure is `Unavailable`. A refusal is
`AiError::Refused`: Anthropic's `stop_reason: "refusal"`, OpenAI's `refusal` text or `finish_reason:
"content_filter"`, Gemini's `promptFeedback.blockReason` or a safety `finishReason`. A stream ends with exactly one
`Delta::End` or one error; a body that closes early is `Unavailable`.

| Feature | Anthropic | OpenAI-compatible | Gemini |
|---|---|---|---|
| System text | `system` blocks | `system` message | `systemInstruction` |
| Tools | `tools`, `strict` for a closed schema | `tools` of type `function`, `strict` for a closed schema | `functionDeclarations` with `parametersJsonSchema` |
| Structured output (`schema`) | `output_config.format` `json_schema`; an open schema is refused (`BadRequest`) before the call, since the API needs `additionalProperties: false` on every object | `response_format` `json_schema`, `strict` for a closed schema | `responseMimeType: application/json` + `responseJsonSchema` |
| Images and PDF (`Part::Inline`) | `image` / `document` blocks, base64 | `image_url` data URL / `file` with `file_data` | `inline_data` |
| Streamed tool input | `input_json_delta` as `Delta::ToolInput` | `tool_calls[].function.arguments` deltas | none: calls arrive whole |
| Replayed blocks (`Part::Opaque`) | thinking and redacted thinking blocks, unchanged | none | `thoughtSignature`, reattached to the next part; thought parts |

Timeouts: `RUSETECT_AI_CONNECT_TIMEOUT_SECS` (default 10) and `RUSETECT_AI_TIMEOUT_SECS` (default 600), whole seconds
above 0. `RUSETECT_AI_TIMEOUT_SECS` bounds a whole non-streamed answer; for a stream it is the longest silence allowed
(an idle timeout, reqwest's `read_timeout`), so a long stream that keeps sending is never cut off. A bad value keeps
the default and is listed under `errors`.

HTTP safety (`src/http.rs`):

- **No redirects** are followed (`redirect::Policy::none()`): `x-api-key` and `x-goog-api-key` would otherwise go to
  whatever host a redirect names. A `3xx` answer is `BadRequest`.
- **Size caps**: a non-streamed answer (or error body) over 8 MB, and an SSE line or one event's data over 1 MB, end
  the call with `Unavailable`.
- **Root certificates**: TLS trusts the system root store only (`rustls-tls-native-roots`). The Docker runtime image
  installs `ca-certificates`; Vercel's runtime already provides system roots. If the store is empty, the server prints
  one stderr line at start-up, since every HTTPS call to a provider would fail.

`tests/fake_server.rs` covers these: a redirect whose target must never see a key, an oversized answer and stream
event, and a stream that outlasts the total timeout while it keeps sending.

### Capability caveats

- **Forced `tool_choice`** (`any`, or a named tool) is sent only when the registry entry for that model has
  `forced_tool_choice`; otherwise the adapter answers `BadRequest` before any request. Claude Opus 5.5 and Sonnet 5.5
  return `400` for it, Claude Haiku 5.5 accepts it. OpenAI and Gemini models have no registry entry yet, so a forced
  choice to them is refused until one is added.
- **No sampling parameters or thinking settings** are sent to Anthropic: API version `2026-10-21` rejects
  `temperature`, `top_p` and `top_k`, and current Claude models think adaptively without a `thinking` field.
  `max_tokens` defaults to 16000 for a completion and 64000 for a stream when the request leaves it unset.
- **Strict schemas**: strict mode accepts only a closed schema (every object has `additionalProperties: false` and
  all its properties in `required`). Anthropic and OpenAI tools, and OpenAI's `response_format`, get `strict: true`
  only when the schema is closed (`http::strict_ok`), and `strict: false` otherwise, which those APIs accept.
- **Attachments** must be resolved from `Part::AttachmentRef` to `Part::Inline` (base64) before a request; an
  unresolved reference is `BadRequest`. Only `image/*` and `application/pdf` are accepted by Anthropic and
  OpenAI-compatible servers; whether a self-hosted server takes images or PDFs depends on that server.
- **Gemini tool calls** without an `id` get one made up here (`gemini-call-N`); it is never sent back, and a tool
  result is matched to its call's name through the earlier `Part::ToolCall`.
- **No model ids** for OpenAI or Gemini are in the registry; add them as in "Adding a model" above.

### Unverified against provider docs

These fields follow the providers' documented formats as best known when AI-02 was written, but were not checked
against current documentation or a live call (no keys or docs access then). Check each when both exist:

- OpenAI: `max_completion_tokens` versus `max_tokens` for self-hosted servers (many compatible servers only read
  `max_tokens`); the PDF part `{"type": "file", "file": {"file_data": ...}}`; `stream_options.include_usage`.
- Gemini: `parametersJsonSchema`; `responseJsonSchema`; replaying parts with `thought: true`; `functionCall.id`;
  `alt=sse` streams having no end event (the stream ends when the body closes); the mapping of in-stream errors.

### Tests

Unit tests build request JSON and parse responses and streams from hand-made fixtures in
`crates/rusetect-ai/tests/fixtures` (written to follow each provider's documented format; not recorded traffic).
`tests/fake_server.rs` runs each adapter end to end against a local axum server on a random port: a completion, a
stream and an error, plus wrong keys, a refused connection and a timeout. `tests/live.rs` calls the real providers;
it is `#[ignore]`d and also needs `RUSETECT_AI_IT=1` and the provider's key (paid calls, never run in CI).

## 3. Router, fallback, accounting and admin configuration (AI-03)

`Router` (`crates/rusetect-ai/src/router.rs`) holds the adapters, the routes and their revision. The server builds one
from the gateway (`ai_ops::router`, `AppState.ai_router`); the copilot (section 4) is the first task that calls it.

### Routing and fallback

`Router::complete(profile, req)` and `Router::stream(profile, req)` try the profile's chain in order. Each target gets
the request with its own model id and with other providers' `Part::Opaque` blocks removed.

| Outcome of a target | What the router does |
|---|---|
| `RateLimited`, `Unavailable`, `Timeout` | next target; counts as a breaker failure |
| `Refused` | next target (another model may answer); not a breaker failure |
| `retry-after` on `RateLimited` or `Unavailable` | next target, and this target is skipped ("cooling") for that long, at most `RETRY_AFTER_CAP` (60 s). The request never sleeps |
| breaker open | skipped without a call: `BREAKER_FAILURES` (3) failures within 60 s per `provider:model`; it closes when they are older than 60 s, and a success clears them |
| `BadRequest`, `Auth` | returned at once: the next model would fail the same way |
| a stream's first item is an error, or it closes before any data | next target |
| an error after the first delta | ends the stream with that error; never a fallback, since the caller already has text |

Before any call the router checks every target of the chain against the profile's required capabilities
(`RouterError::Caps`, `422`) and the budget (`RouterError::Budget`, `429`). A profile with no route is
`RouterError::NotConfigured` (`503 {"ai":"not_configured"}`). If every target fails, the last error is returned.
A success returns `CallMeta`: provider, model, configuration revision, `fallback_from` (the first target of the chain
when another one answered), latency and usage; a stream starts with `Routed::Start(Target)` (the target that answers, sent just before its first delta) and ends
with `Routed::Done(CallMeta)`.

`ai_ops::router_error` is the answer a task handler gives: `NotConfigured` `503`, `Caps` `422 ai_route_capability`,
`Budget` and `RateLimited` `429` (`ai_budget_exhausted`, `ai_rate_limited`), `BadRequest` `400`, `Refused` `422`, `Auth`
`502` (the server's key, not the caller's fault), `Timeout` `504`, otherwise `503`. Only the error kind is returned,
never the provider's message, which can quote the request.

### Accounting and budget

Every provider call is recorded: provider, model, latency, input and output tokens, outcome (`ok`, `error`, or
`cancelled` when the caller drops the future or stream, with the usage that had arrived) and error kind (no request
or answer text). The last `RING` (500) records stay in memory; token counters per UTC day are kept in memory and, with
Redis (`REDIS_URL`/`KV_URL`, the live store's pool), in the hash `{prefix}ai:tokens:{YYYY-MM-DD}` (fields
`{provider}:input` and `{provider}:output`, 3-day expiry), shared by every instance. If Redis does not answer, the
instance's own counters are used.

`RUSETECT_AI_DAILY_TOKENS` caps input plus output tokens per UTC day. Once the count reaches it, every routed call is
refused with `429 ai_budget_exhausted` until the next day. A value that is not a whole number allows no tokens (a typo
must not lift the cap). The check runs before a call, so the call that crosses the cap finishes.

`GET /api/v2/ai/status` adds the router's part to the AI-01 body: `config_rev`, `routes` (the ones in force),
`health` (per `provider:model`: `breaker` `closed`, `open` or `cooling`, and `recent_failures`), `latency_ms` (per
provider over the successful calls in the ring: `p50`, `p95`, `calls`), `recent_calls`, `recent_errors`,
`tokens_today` (`input`, `output`, `total`, per field, and `source` `redis` or `memory`) and `budget` (`daily_tokens`,
`exhausted`). Names and numbers only (`router_status_never_contains_a_key`).

### Admin configuration API

`GET /api/v2/ai/config` and `PUT /api/v2/ai/config` are for a supervisor key only (the gate refuses other roles outside
demo mode; the handler refuses them always). In demo mode `PUT` is refused to everyone with `403 demo_route_refused`:
`/v2/demo/analysts` publishes the demo supervisor key, so anyone could otherwise change the routes. `GET` stays open to
the demo supervisor. `PUT` needs a fresh `X-Nonce` and the body
`{"revision": <the revision being replaced>, "routes": {"profile": ["provider:model", ...]}}`, which replaces every
route (a profile left out has no route). Unknown fields are refused.

- Every target is checked as at start-up: known profile, non-empty chain, `provider:model`, in the registry, with the
  profile's capabilities, and a provider with a key. Any failure is `422` and nothing changes.
- `revision` must be the one in force, else `409` (read the configuration again). The new revision is one higher.
- With Redis the configuration is saved as `{prefix}ai:config` (`{revision, routes, updated_by, updated_at}`, no keys)
  by a Lua compare-and-set, and takes precedence over `RUSETECT_AI_ROUTES`. Other instances load it on their next
  `/api/v2/ai/status` or `/api/v2/ai/config` request. Redis is the authority: what it holds replaces an instance's copy
  whatever the revision, and when it holds nothing (restarted without persistence) the routes in force stay at revision
  0, so a `PUT` at revision 0 takes effect. Without Redis it lives in this instance's memory: the answer says
  `"store": "memory", "persisted": false` with a note that it is lost on restart.
- Every change appends `ai_config_changed` to the ledger: `who`, `revision`, `persisted` and `diff`
  (`{profile: {"from": [...], "to": [...]}}`, target names only). Refused requests append nothing.

### Provenance

`ai_ops::append_ai_output(desk, &AiOutput{..})` appends the `ai_output` ledger event through `ReviewDesk::append`, so it
joins the hash chain: `task`, `run_id`, `provider`, `model`, `model_version` (the id the provider reported),
`config_rev`, `fallback_from`, `prompt_sha256` and `output_sha256` (SHA-256 of the canonical JSON of the request and of
the output parts), `input_refs` (ids of what the model read, never contents), `usage` and `latency_ms`. No prompt or
output text enters the ledger (`ai_output_event_holds_hashes_not_text`). The copilot calls it once per turn.

### Tests

Router (`router.rs`, scripted providers): fallback order for each advancing error, `BadRequest`/`Auth` not advancing,
the breaker opening after three failures and closing after the window, `retry-after` cooling capped, the stream rule
(fallback before the first delta only), the capability `422`, budget exhaustion and the configuration compare-and-set.
Server: `ai_ops.rs` (status without keys, error answers, the provenance event, Redis token counters) and
`tests/ai_admin.rs` (role, nonce, validation, revision, the ledger entry, status, and with Redis: persistence, a second
instance reading it, a stale write refused, and a `PUT` at revision 0 taking effect after Redis lost the key). Redis tests start their own `redis-server` and are skipped without it.

## 4. Copilot (AI-04)

`POST /api/v2/ai/copilot` (`crates/rusetect-server/src/copilot.rs`) answers an analyst's question about the page in
view. It uses the `reasoning` profile (stream, tools) through the router, so fallback, breakers, accounting and the
daily budget apply. Before each turn it loads the route configuration from Redis (`ai_ops::sync`), so a turn uses the
routes in force.

### Contract

- Access: any role, through the normal gate (it reads; outside demo mode a known key is required, `401` otherwise), and
  a fresh `X-Nonce` (`409`).
- Body: `{"conversation_id": "<from an earlier done>"?, "message": "<1 to 4000 characters>", "context": {"page": "...",
  "selection": {"kind": "...", "id": "..."}?}}`; unknown fields `422`. The context goes in the user message as data.
- At most `MAX_TURNS_PER_KEY` (2) turns run at once per analyst key (counted by the key's SHA-256); another gets
  `429 {"code": "copilot_busy"}`. The count is in memory, so the cap is per instance.
- `503 {"ai":"not_configured"}` when no router exists or the `reasoning` profile has no route; `404` for a conversation
  that does not exist, has expired or belongs to another analyst.
- Otherwise `200 text/event-stream` (axum `Sse`, a keep-alive comment every 15 s). Events, in order:

| Event | Data |
|---|---|
| `meta` | `{run_id, conversation_id, provider, model, model_version, task: "copilot"}`; first, and again if a later round is answered by another target |
| `delta` | `{text}`: answer text as it streams, placeholders restored |
| `tool_call` | `{id, name, args}`: placeholders restored, `<` and `>` as look-alikes |
| `tool_result` | `{id, ok, summary, refs[]}`: `summary` is the route, status and size; `refs` are the ids a statement may cite |
| `statement` | `{id, type, text, sources[]}` (between the `answer` call and its result) |
| `usage` | `{input_tokens, output_tokens, tool_calls}` for the whole turn |
| `done` | `{ledger_seq, output_sha256, conversation_id, statements, statements_dropped}`; last |
| `error` | `{kind, message}`: the router's error kinds (`ai_unavailable`, `ai_budget_exhausted`, ...), `ai_refused`, `max_tokens`, `turn_budget`, `round_limit`; ends the stream without `done` |

### Tools and limits

The model has two tools. `api_get {path}` reads one of the allowlisted GET routes: `/v2/alerts`,
`/v2/alerts/{id}/evidence`, `/v2/transactions`, `/v2/transactions/{id}`, `/v2/graph`, `/v2/dashboard`,
`/v2/investigations/{id}`, `/v2/audit`, `/v2/model-card`, with an optional plain query string. The dispatcher
(`check_tool`) refuses any method but GET and any other path, including `..`, encoded or unusual characters and extra
segments. An allowed call runs in-process through the whole app (`build_app` with `tower::ServiceExt::oneshot`) with
the caller's own `X-Analyst-Key` (and their address, so it counts against their rate limit): the gate and each
handler's `require_reader` decide exactly as over HTTP. `answer {statements}` ends the turn. Any other tool name, such
as `approve_block`, gets an error result: there is no tool that writes.

| Limit | Value |
|---|---|
| `api_get` calls per turn | `MAX_TOOL_CALLS` (8); later calls get an error result |
| model calls per turn | 10 (`round_limit` error after that) |
| tool result seen by the model | `TOOL_RESULT_BYTES` (32 KB), cut on a character boundary and marked as cut |
| tokens per turn | `TURN_TOKENS` (100,000 input plus output, summed over the turn's calls), on top of `RUSETECT_AI_DAILY_TOKENS` |
| output per call | 4,096 tokens; a call stopped at that cap never runs its tools |

### Answers and the source check

Statements are typed as the narrative draft's types (`rusetect::narrative::TYPES`) except `analyst_conclusion`, which
only an analyst writes, plus `recommendation`: `observed_fact`, `model_output`, `rule_finding`, `interpretation`,
`recommendation`. The server drops a statement with another type, no text, or no sources, and any statement citing a
source that no `api_get` call returned in this turn (an id in the result, or `GET <path>` itself) before the model
message holding the `answer` (an `answer` sent in the same message as an `api_get` cannot cite that read's result). This is the
"never invent evidence" check; `done` counts what was dropped. All model text is plain: `<` and `>` become look-alike
characters (U+2039, U+203A) in `delta` and `statement`, so no markup survives even if a page inserts it as HTML.

### Redaction

Unless every target of the `reasoning` chain is named in `RUSETECT_AI_ALLOW_PII` (comma-separated providers; empty by
default, so redaction is on), identifiers are replaced before a provider sees them: values under account, payee,
payer, VPA and name keys (`*_account`, `account`, `payee`, `payer`, `identifier`, `*vpa*`, `*_name`; for
`BANK:ACCOUNT` the account part; `from` and `to` only for a `BANK:ACCOUNT`, `BANK_ACCOUNT` or `BANK·ACCOUNT` value with a
bank code of 3 or more digits, since those keys also hold status changes such as `{"from": "open", "to": "triaged"}`), UPI ids and e-mail addresses, runs of 9 to 18 digits, and every value already known
to the conversation wherever it appears. They become `[ACCT_n]`, `[VPA_n]`, `[NAME_n]`. The map stays on the server
with the conversation; tokens in tool arguments, deltas and statements are restored for the caller. An identifier an
analyst types that matches none of these rules and was not seen in a tool result is not redacted. A conversation
records whether its history went out redacted: if earlier turns ran unredacted and the chain now includes a provider
not in `RUSETECT_AI_ALLOW_PII`, the stored history is redacted before it is sent (identifiers learnt from its tool
results, a tool result that was cut and so cannot be parsed is withheld, and opaque provider blocks are dropped).

### Conversations

A conversation is kept in the provider-neutral format (`Message` and `Part`, as the providers saw them, plus the
placeholder map) at `{prefix}ai:conv:{id}` in Redis with a 24-hour expiry, or in this instance's memory with the same
expiry (at most 10,000). It keeps the last 40 messages, starting at a question. Because the format is neutral, a
conversation continues when the route switches provider; another provider's `Part::Opaque` blocks (for example Anthropic
thinking blocks) are dropped by `drop_opaque_except` before the request. Two turns at once on one conversation keep the
later.

### Safety

- Prompt injection: the system prompt is a constant. Tool output and page context go only into tool results and the
  user message, never the system prompt, and the system prompt tells the model they are data. More importantly, no
  tool writes, so an injected instruction has nothing to call.
- Role: the copilot can read only what the caller's key can read, because every tool call passes the gate with that key.
- Provenance: each finished turn appends one `ai_output` entry (section 3): `task: "copilot"`, the turn's `run_id`,
  provider and model of the last call, summed usage, hashes of the last request and of the turn's output parts, and the
  ids read (`input_refs`, without any redacted identifier). `done` carries its `seq` and `output_sha256`.

### Tests

`copilot.rs`: the redaction round trip (and streamed restoration across split tokens), the dispatcher's GET-only
allowlist, the statement types, history trimming, `from`/`to` redaction
(a status change stays visible, an account is redacted), redacting a history stored unredacted, and the per-key turn
cap. `tests/copilot.rs` with `MockProvider` scripted to call tools:
`503` before configuration, `401`, `409`, `422` and `404`; the dispatcher with the caller's key (a viewer reads, no key
and an unknown key get `401` inside the tool, supervisor-only and write routes never run); SSE event order; refused
tools (`/v2/ai/config`, a `POST`, `approve_block`); unsupported statements dropped; plain text; no account reaching the
provider; the `ai_output` entry; a provider switch mid-conversation (history kept, opaque parts dropped, placeholders
restored); an `answer` in the same message as the `api_get` it cites (dropped); a conversation that turns redaction
on (no identifier from the unredacted turn reaches the next provider); plain `tool_call` args; a prompt injection in a case title (no write, only in a tool result); the tool-call limit; a provider error;
and, with Redis, the stored conversation and its TTL.
