//! RuseTect AI gateway (docs/AI.md): provider-neutral chat types and the `Provider` trait, the embedded model
//! capability registry, configuration from the environment, and the Anthropic, OpenAI-compatible and Gemini adapters.
//! The router (`router.rs`) adds fallback, circuit breakers, accounting and the daily budget; nothing calls a provider
//! until a task uses it.
pub mod anthropic;
pub mod config;
pub mod gemini;
pub mod http;
pub mod openai_compat;
#[cfg(any(test, feature = "mock"))]
pub mod mock;
pub mod provider;
pub mod registry;
pub mod router;

pub use config::{ConfigError, Gateway, Target};
pub use http::Timeouts;
pub use provider::{AiError, ChatReq, ChatResp, Delta, Message, Part, Provider, Role, StopReason, Tool, ToolChoice, Usage};
pub use registry::{Cap, Caps, ModelEntry, Profile, Registry, RouteError};
pub use router::{CallMeta, CallRecord, DayStore, RouteConfig, Routed, Router, RouterError};
