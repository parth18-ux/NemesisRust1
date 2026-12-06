//! RuseTect AI gateway foundation (docs/AI.md): provider-neutral chat types and the `Provider` trait, the embedded
//! model capability registry, and configuration from the environment. No provider adapter is built in yet, so
//! nothing here makes a network call.
pub mod config;
#[cfg(test)]
mod mock;
pub mod provider;
pub mod registry;

pub use config::{ConfigError, Gateway, Target};
pub use provider::{AiError, ChatReq, ChatResp, Delta, Message, Part, Provider, Role, StopReason, Tool, ToolChoice, Usage};
pub use registry::{Cap, Caps, ModelEntry, Profile, Registry, RouteError};
