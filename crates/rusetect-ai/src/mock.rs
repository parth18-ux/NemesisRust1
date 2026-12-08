//! A scripted provider for tests (feature `mock`, also built for this crate's own tests): each call takes the next
//! scripted answer (the last one repeats), streams it as deltas followed by a fixed usage, and records the request.
use crate::provider::{AiError, ChatReq, ChatResp, Delta, Part, Provider, StopReason, Usage};
use futures_util::future::BoxFuture;
use futures_util::stream::{self, BoxStream, StreamExt};
use std::collections::VecDeque;
use std::sync::Mutex;

/// Usage every mock answer reports.
pub const MOCK_USAGE: Usage = Usage { input_tokens: 10, output_tokens: 5 };

pub struct MockProvider {
    id: String,
    usage: Usage,
    answers: Mutex<VecDeque<Result<Vec<Part>, AiError>>>,
    /// every request received, in order
    pub seen: Mutex<Vec<ChatReq>>,
}

impl MockProvider {
    pub fn new(id: &str, answers: Vec<Result<Vec<Part>, AiError>>) -> MockProvider {
        MockProvider { id: id.into(), usage: MOCK_USAGE, answers: Mutex::new(answers.into()), seen: Mutex::default() }
    }

    /// The usage every answer reports instead of [`MOCK_USAGE`].
    pub fn with_usage(self, usage: Usage) -> MockProvider {
        MockProvider { usage, ..self }
    }

    fn next(&self, req: &ChatReq) -> Result<Vec<Part>, AiError> {
        self.seen.lock().unwrap_or_else(|p| p.into_inner()).push(req.clone());
        let mut q = self.answers.lock().unwrap_or_else(|p| p.into_inner());
        let a = if q.len() > 1 { q.pop_front() } else { q.front().cloned() };
        a.unwrap_or_else(|| Err(AiError::Unavailable("mock has no answer".into(), None)))
    }
}

impl Provider for MockProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn complete<'a>(&'a self, req: &'a ChatReq) -> BoxFuture<'a, Result<ChatResp, AiError>> {
        Box::pin(async move { Ok(ChatResp { model: req.model.clone(), parts: self.next(req)?, usage: self.usage, ..Default::default() }) })
    }

    fn stream<'a>(&'a self, req: &'a ChatReq) -> BoxStream<'a, Result<Delta, AiError>> {
        let items: Vec<Result<Delta, AiError>> = match self.next(req) {
            Ok(parts) => {
                let tools = parts.iter().any(|p| matches!(p, Part::ToolCall { .. }));
                parts.into_iter().map(|p| Ok(match p {
                    Part::Text { text } => Delta::Text(text),
                    other => Delta::Part(other),
                })).chain([Ok(Delta::Usage(self.usage)), Ok(Delta::End(if tools { StopReason::ToolUse } else { StopReason::EndTurn }))]).collect()
            }
            Err(e) => vec![Err(e)],
        };
        stream::iter(items).boxed()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{Message, Role};
    use futures_util::future;
    use serde_json::json;
    use std::sync::Arc;

    fn req() -> ChatReq {
        ChatReq { model: "m".into(), messages: vec![Message { role: Role::User, parts: vec![Part::Text { text: "hi".into() }] }], ..Default::default() }
    }

    /// A second provider type, to show different adapters share one `Vec<Arc<dyn Provider>>`.
    struct Down;

    impl Provider for Down {
        fn id(&self) -> &str {
            "down"
        }
        fn complete<'a>(&'a self, _req: &'a ChatReq) -> BoxFuture<'a, Result<ChatResp, AiError>> {
            Box::pin(future::ready(Err(AiError::Unavailable("down".into(), None))))
        }
        fn stream<'a>(&'a self, _req: &'a ChatReq) -> BoxStream<'a, Result<Delta, AiError>> {
            stream::empty().boxed()
        }
    }

    #[tokio::test]
    async fn mock_completes_and_streams_through_the_trait() {
        let call = Part::ToolCall { id: "t1".into(), name: "lookup".into(), input: json!({"q": 1}) };
        let p = MockProvider::new("mock", vec![Ok(vec![Part::Text { text: "ok".into() }, call.clone()])]);
        assert_eq!(p.complete(&req()).await.unwrap().parts.len(), 2);
        let got: Vec<_> = p.stream(&req()).collect().await;
        assert_eq!(got, vec![Ok(Delta::Text("ok".into())), Ok(Delta::Part(call)), Ok(Delta::Usage(MOCK_USAGE)), Ok(Delta::End(StopReason::ToolUse))]);
        assert_eq!(p.seen.lock().unwrap().len(), 2, "requests are recorded");
        let p = MockProvider::new("mock", vec![Err(AiError::RateLimited("slow down".into(), None))]);
        assert_eq!(p.complete(&req()).await.unwrap_err(), AiError::RateLimited("slow down".into(), None));
        assert_eq!(p.stream(&req()).collect::<Vec<_>>().await, vec![Err(AiError::RateLimited("slow down".into(), None))]);
    }

    #[tokio::test]
    async fn different_providers_share_one_dyn_vec() {
        let ps: Vec<Arc<dyn Provider>> = vec![Arc::new(Down), Arc::new(MockProvider::new("mock", vec![Ok(vec![Part::Text { text: "ok".into() }])]))];
        let r = req();
        let mut got = vec![];
        for p in &ps {
            got.push((p.id().to_string(), p.complete(&r).await.map(|c| c.parts.len())));
        }
        assert_eq!(got, [("down".to_string(), Err(AiError::Unavailable("down".into(), None))), ("mock".to_string(), Ok(1))]);
    }

    #[test]
    fn chat_parts_serialise_with_a_type_tag() {
        let v = serde_json::to_value(Part::AttachmentRef { id: "f1".into(), media_type: "application/pdf".into() }).unwrap();
        assert_eq!(v, json!({"type": "attachment_ref", "id": "f1", "media_type": "application/pdf"}));
    }

    #[test]
    fn opaque_parts_round_trip_and_are_dropped_on_a_provider_switch() {
        let thinking = Part::Opaque { provider: "anthropic".into(), data: json!({"type": "thinking", "thinking": "", "signature": "sig"}) };
        let back: Part = serde_json::from_value(serde_json::to_value(&thinking).unwrap()).unwrap();
        assert_eq!(back, thinking, "data comes back unchanged");
        let text = Part::Text { text: "answer".into() };
        let mut r = ChatReq { messages: vec![Message { role: Role::Assistant, parts: vec![thinking.clone(), text.clone()] }], ..Default::default() };
        r.drop_opaque_except("anthropic");
        assert_eq!(r.messages[0].parts, [thinking, text.clone()]);
        r.drop_opaque_except("openai");
        assert_eq!(r.messages[0].parts, [text]);
    }
}
