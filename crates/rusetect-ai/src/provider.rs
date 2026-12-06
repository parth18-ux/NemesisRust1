//! Provider-neutral request and response types and the trait every provider adapter implements.
use futures_util::stream::BoxStream;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::future::Future;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    System,
    User,
    Assistant,
}

/// One piece of a message. Attachments are referenced by id, never inlined, so requests stay small and loggable.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Part {
    Text { text: String },
    ToolCall { id: String, name: String, input: Value },
    ToolResult { id: String, content: Value, is_error: bool },
    AttachmentRef { id: String, media_type: String },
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatReq {
    pub model: String,
    pub messages: Vec<Message>,
    pub tools: Vec<Tool>,
    /// JSON schema the answer must follow (structured output), if any
    pub schema: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatResp {
    pub model: String,
    pub parts: Vec<Part>,
}

/// One streamed increment: answer text as it arrives, or a finished part (such as a whole tool call).
#[derive(Debug, Clone, PartialEq)]
pub enum Delta {
    Text(String),
    Part(Part),
}

/// Provider failures in kinds a router can act on (retry, fall back, or report).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AiError {
    #[error("rate limited: {0}")]
    RateLimited(String),
    #[error("provider unavailable: {0}")]
    Unavailable(String),
    #[error("refused by the model: {0}")]
    Refused(String),
    #[error("bad request: {0}")]
    BadRequest(String),
    #[error("authentication failed: {0}")]
    Auth(String),
    #[error("timed out: {0}")]
    Timeout(String),
}

pub trait Provider: Send + Sync {
    fn id(&self) -> &str;
    /// Implementations may write `async fn complete`; the `Send` bound lets the server run it on any worker.
    fn complete(&self, req: &ChatReq) -> impl Future<Output = Result<ChatResp, AiError>> + Send;
    fn stream(&self, req: &ChatReq) -> BoxStream<'_, Result<Delta, AiError>>;
}
