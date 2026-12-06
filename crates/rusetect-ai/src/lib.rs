//! RuseTect AI gateway (docs/AI.md): provider-neutral chat types and the `Provider` trait, the embedded model
//! capability registry, configuration from the environment, and the Anthropic, OpenAI-compatible and Gemini adapters.
//! Nothing calls a provider until a caller asks `Gateway::provider` for an adapter and uses it.
pub mod anthropic;
pub mod config;
pub mod gemini;
pub mod http;
pub mod openai_compat;
#[cfg(test)]
mod mock;
pub mod provider;
pub mod registry;

pub use config::{ConfigError, Gateway, Target};
pub use http::Timeouts;
pub use provider::{AiError, ChatReq, ChatResp, Delta, Message, Part, Provider, Role, StopReason, Tool, ToolChoice, Usage};
pub use registry::{Cap, Caps, ModelEntry, Profile, Registry, RouteError};
