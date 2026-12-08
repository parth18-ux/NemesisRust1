//! Provider-neutral request and response types and the trait every provider adapter implements.
//! Enums that will grow are `#[non_exhaustive]`; `ChatReq` and `ChatResp` derive `Default`, so build them with
//! `..Default::default()` and a new field does not break callers.
use futures_util::future::BoxFuture;
use futures_util::stream::BoxStream;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    System,
    User,
    Assistant,
}

/// One piece of a message. Attachments are referenced by id (`AttachmentRef`) so requests stay small and loggable;
/// the caller resolves a reference to `Inline` just before the request goes to a provider, and adapters refuse an
/// unresolved reference.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
#[non_exhaustive]
pub enum Part {
    Text { text: String },
    ToolCall { id: String, name: String, input: Value },
    ToolResult { id: String, content: Value, is_error: bool },
    AttachmentRef { id: String, media_type: String },
    /// attachment bytes, base64 (no line breaks), e.g. `image/png` or `application/pdf`
    Inline { media_type: String, data: String },
    /// A provider-specific block passed back unchanged on the next turn to the same provider (for example an
    /// Anthropic thinking block, which must be replayed as received); `ChatReq::drop_opaque_except` removes it on a
    /// provider switch.
    Opaque { provider: String, data: Value },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub role: Role,
    pub parts: Vec<Part>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Tool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

/// Which tool the model may call. `Any` and `Tool` need the `forced_tool_choice` capability.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
#[non_exhaustive]
pub enum ToolChoice {
    #[default]
    Auto,
    None,
    Any,
    Tool { name: String },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatReq {
    pub model: String,
    pub messages: Vec<Message>,
    pub tools: Vec<Tool>,
    pub tool_choice: ToolChoice,
    /// JSON schema the answer must follow (structured output), if any
    pub schema: Option<Value>,
    /// output cap; `None` lets the adapter choose
    pub max_tokens: Option<u32>,
}

impl ChatReq {
    /// Remove opaque parts that belong to another provider, before sending this request to `provider`.
    pub fn drop_opaque_except(&mut self, provider: &str) {
        for m in &mut self.messages {
            m.parts.retain(|part| !matches!(part, Part::Opaque { provider: owner, .. } if owner != provider));
        }
    }
}

/// Why the model stopped.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum StopReason {
    #[default]
    EndTurn,
    MaxTokens,
    ToolUse,
    Refusal,
    /// a provider reason with no neutral equivalent, as the provider spelt it
    Other(String),
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatResp {
    pub model: String,
    pub parts: Vec<Part>,
    pub stop: StopReason,
    pub usage: Usage,
}

/// One streamed increment.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum Delta {
    /// answer text as it arrives
    Text(String),
    /// a fragment of the JSON input of tool call `id`; the finished call follows as `Part`
    ToolInput { id: String, json: String },
    /// a finished part (a whole tool call, an opaque block)
    Part(Part),
    Usage(Usage),
    /// end of stream; nothing follows
    End(StopReason),
}

/// Provider failures in kinds a router can act on (retry, fall back, or report).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum AiError {
    /// the provider's `retry-after`, when it sent one
    #[error("rate limited: {0}")]
    RateLimited(String, Option<Duration>),
    #[error("provider unavailable: {0}")]
    Unavailable(String, Option<Duration>),
    #[error("refused by the model: {0}")]
    Refused(String),
    #[error("bad request: {0}")]
    BadRequest(String),
    #[error("authentication failed: {0}")]
    Auth(String),
    #[error("timed out: {0}")]
    Timeout(String),
}

/// Object safe, so a router can hold `Arc<dyn Provider>` of different adapters. Implement `complete` as
/// `Box::pin(async move { ... })`.
pub trait Provider: Send + Sync {
    fn id(&self) -> &str;
    fn complete<'a>(&'a self, req: &'a ChatReq) -> BoxFuture<'a, Result<ChatResp, AiError>>;
    fn stream<'a>(&'a self, req: &'a ChatReq) -> BoxStream<'a, Result<Delta, AiError>>;
}
