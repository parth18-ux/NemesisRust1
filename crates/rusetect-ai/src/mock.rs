//! A scripted provider for tests: answers with fixed parts or a fixed error, and streams the same parts.
use crate::provider::{AiError, ChatReq, ChatResp, Delta, Part, Provider, StopReason};
use futures_util::future::BoxFuture;
use futures_util::stream::{self, BoxStream, StreamExt};

pub struct MockProvider {
    pub answer: Result<Vec<Part>, AiError>,
}

impl Provider for MockProvider {
    fn id(&self) -> &str {
        "mock"
    }

    fn complete<'a>(&'a self, req: &'a ChatReq) -> BoxFuture<'a, Result<ChatResp, AiError>> {
        Box::pin(async move { Ok(ChatResp { model: req.model.clone(), parts: self.answer.clone()?, ..Default::default() }) })
    }

    fn stream<'a>(&'a self, _req: &'a ChatReq) -> BoxStream<'a, Result<Delta, AiError>> {
        let items: Vec<Result<Delta, AiError>> = match &self.answer {
            Ok(parts) => parts.iter().map(|p| Ok(match p {
                Part::Text { text } => Delta::Text(text.clone()),
                other => Delta::Part(other.clone()),
            })).chain([Ok(Delta::End(StopReason::EndTurn))]).collect(),
            Err(e) => vec![Err(e.clone())],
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
        let p = MockProvider { answer: Ok(vec![Part::Text { text: "ok".into() }, call.clone()]) };
        assert_eq!(p.complete(&req()).await.unwrap().parts.len(), 2);
        let got: Vec<_> = p.stream(&req()).collect().await;
        assert_eq!(got, vec![Ok(Delta::Text("ok".into())), Ok(Delta::Part(call)), Ok(Delta::End(StopReason::EndTurn))]);
        let p = MockProvider { answer: Err(AiError::RateLimited("slow down".into(), None)) };
        assert_eq!(p.complete(&req()).await.unwrap_err(), AiError::RateLimited("slow down".into(), None));
        assert_eq!(p.stream(&req()).collect::<Vec<_>>().await, vec![Err(AiError::RateLimited("slow down".into(), None))]);
    }

    #[tokio::test]
    async fn different_providers_share_one_dyn_vec() {
        let ps: Vec<Arc<dyn Provider>> = vec![Arc::new(Down), Arc::new(MockProvider { answer: Ok(vec![Part::Text { text: "ok".into() }]) })];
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
