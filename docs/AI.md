# AI gateway

## 1. Foundation (AI-01)

The AI gateway lets RuseTect call language models from more than one provider through one interface. AI-01 lays the
foundation only: no provider adapter, router or streaming endpoint exists yet, and nothing sends a request to any
provider. Those arrive in later changes (adapters in AI-02).

### Architecture

| Part | Where | What it does |
|---|---|---|
| `Provider` trait and chat types | `crates/rusetect-ai/src/provider.rs` | `id`, `complete` (async) and `stream` (a boxed stream of `Delta`). `ChatReq` is provider neutral: messages made of parts (`text`, `tool_call`, `tool_result`, `attachment_ref`), tools, an optional JSON schema, and the model. Failures are typed `AiError`: `RateLimited`, `Unavailable`, `Refused`, `BadRequest`, `Auth`, `Timeout` |
| Capability registry | `crates/rusetect-ai/models.json`, `src/registry.rs` | One entry per model: `{provider, model, caps, context, max_out}`, with `caps` = `stream`, `structured`, `tools`, `forced_tool_choice`, `image`, `pdf`, `citations`. Compiled into the binary |
| Task profiles | `src/registry.rs` (`Profile::required`) | `reasoning` (stream, tools), `investigation` (tools, structured, citations), `fast` (stream), `multimodal` (image, pdf), `verify` (structured) |
| Configuration | `src/config.rs` (`Gateway::from_env`) | Keys and routes from the environment, checked against the registry at start-up |
| Server | `crates/rusetect-server/src/ai.rs` | `AppState.ai: Option<Gateway>`; `GET /api/v2/ai/status`; every other `/api/v2/ai/*` path |
| Test double | `src/mock.rs` (`MockProvider`, test builds only) | Scripted answers and errors through the trait |

### Environment variables

| Variable | Meaning |
|---|---|
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | Provider keys. Read only from the environment, never from a file or request |
| `RUSETECT_AI_SELFHOSTED_URL`, `RUSETECT_AI_SELFHOSTED_KEY` | A self-hosted model server; the URL turns the `selfhosted` provider on, the key is optional |
| `RUSETECT_AI_ROUTES` | JSON object, task profile to a list of `provider:model`, e.g. `{"reasoning": ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5-5"], "fast": ["anthropic:claude-haiku-5-5"]}`. List order is the fallback chain |

Blank values count as unset. At start-up `check_config` refuses to start when `RUSETECT_AI_ROUTES` is not such an
object, names an unknown profile, has an empty list or a target that is not `provider:model`, names a model missing
from the registry, names a model that lacks a capability its profile needs, or names a provider with no key.

### Not configured is the default

With no provider key (and no self-hosted URL) the gateway is off: `AppState.ai` is `None`,
`GET /api/v2/ai/status` reports `"configured": false`, and every other `/api/v2/ai/*` path answers
`503 {"ai":"not_configured"}`. Once a key is set, those other paths answer `404` until AI-02 adds endpoints.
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

### Adding a model (OpenAI, Gemini or self-hosted)

The registry holds only the three Anthropic models for now; OpenAI and Gemini model ids are chosen later. To add one:

1. Add an entry to `crates/rusetect-ai/models.json` with `provider` (`openai`, `gemini` or `selfhosted`), the exact
   model id, every `caps` field (a missing or misspelt field fails to load), `context` and `max_out`, all taken from
   the provider's documentation.
2. Extend `embedded_registry_loads_with_the_anthropic_models` (`src/registry.rs`) with the new id.
3. Set the provider's key and reference the model as `provider:model` in `RUSETECT_AI_ROUTES`.
