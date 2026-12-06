# AI gateway

## 1. Foundation (AI-01)

The AI gateway lets RuseTect call language models from more than one provider through one interface. AI-01 lays the
foundation only: no provider adapter, router or streaming endpoint exists yet, and nothing sends a request to any
provider. Those arrive in later changes (adapters in AI-02).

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
| `RUSETECT_AI_SELFHOSTED_URL`, `RUSETECT_AI_SELFHOSTED_KEY` | A self-hosted model server; the URL turns the `selfhosted` provider on, the key is optional |
| `RUSETECT_AI_ROUTES` | JSON object, task profile to a list of `provider:model`, e.g. `{"reasoning": ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5-5"], "fast": ["anthropic:claude-haiku-5-5"]}`. List order is the fallback chain |

Blank values count as unset. A bad AI route never stops the server, because that would also stop fraud scoring.
At start-up a route is dropped when its profile is unknown, its list is empty, a target is not `provider:model`, a
model is missing from the registry or lacks a capability its profile needs, or a provider has no key (one bad target
drops the whole chain). If `RUSETECT_AI_ROUTES` is not a JSON object, every route is dropped. Each dropped route
prints one stderr line and is listed under `errors` in `/api/v2/ai/status` (profile and target names only, never a
key); its task then answers `503 {"ai":"not_configured"}`. With no provider key at all the gateway is off and routes
are not checked.

### Not configured is the default

With no provider key (and no self-hosted URL) the gateway is off: `AppState.ai` is `None`,
`GET /api/v2/ai/status` reports `"configured": false`. No AI task endpoint exists yet, so every other
`/api/v2/ai/*` path is `404`, configured or not. AI-02 adds the task endpoints; each takes its route through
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
