# AI gateway

## 1. Foundation (AI-01)

The AI gateway lets RuseTect call language models from more than one provider through one interface. AI-01 lays the
foundation only: no provider adapter, router or streaming endpoint exists yet, and nothing sends a request to any
provider. The adapters arrived in AI-02 (section 2); the router and task endpoints come later.

### Architecture

| Part | Where | What it does |
|---|---|---|
| `Provider` trait and chat types | `crates/rusetect-ai/src/provider.rs` | `id`, `complete` (a boxed future) and `stream` (a boxed stream of `Delta`); object safe, so a router holds `Arc<dyn Provider>`. `ChatReq` is provider neutral: the model, messages made of parts (`text`, `tool_call`, `tool_result`, `attachment_ref`, `opaque`), tools, `tool_choice`, an optional JSON schema and `max_tokens`. `ChatResp` adds the stop reason (`stop`) and `usage`. `Delta` is text, a tool-input JSON fragment, a finished part, usage, or end of stream. Failures are typed `AiError`: `RateLimited`, `Unavailable`, `Refused`, `BadRequest`, `Auth`, `Timeout`. Enums that will grow are `#[non_exhaustive]`, and `ChatReq`/`ChatResp` derive `Default`, so later fields do not break callers |
| Capability registry | `crates/rusetect-ai/models.json`, `src/registry.rs` | One entry per model: `{provider, model, caps, context, max_out}`, with `caps` = `stream`, `structured`, `tools`, `forced_tool_choice`, `image`, `pdf`, `citations`. Compiled into the binary |
| Task profiles | `src/registry.rs` (`Profile::required`) | `reasoning` (stream, tools), `investigation` (tools, structured, citations), `fast` (stream), `multimodal` (image, pdf), `verify` (structured) |
| Configuration | `src/config.rs` (`Gateway::from_env`) | Keys and routes from the environment, checked against the registry at start-up |
| Server | `crates/rusetect-server/src/ai.rs` | `AppState.ai: Option<Gateway>`; `GET /api/v2/ai/status`; `route` (the `503` a task handler gives); every other `/api/v2/ai/*` path is `404` |
| Test double | `src/mock.rs` (`MockProvider`, test builds only) | Scripted answers and errors through the trait |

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
`GET /api/v2/ai/status` reports `"configured": false`. No AI task endpoint exists yet, so every other
`/api/v2/ai/*` path is `404`, configured or not. A later change adds the task endpoints; each takes its route through
`ai::route` and answers `503 {"ai":"not_configured"}` while the gateway is off or its profile has no working route
(`a_dropped_route_is_listed_and_its_task_is_not_configured`).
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
| Structured output (`schema`) | `output_config.format` `json_schema` | `response_format` `json_schema`, `strict` for a closed schema | `responseMimeType: application/json` + `responseJsonSchema` |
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
