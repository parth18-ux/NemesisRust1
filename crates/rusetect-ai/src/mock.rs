//! A scripted provider for tests: answers with fixed parts or a fixed error, and streams the same parts.
use crate::provider::{AiError, ChatReq, ChatResp, Delta, Part, Provider};
use futures_util::stream::{self, BoxStream, StreamExt};

pub struct MockProvider {
    pub answer: Result<Vec<Part>, AiError>,
}

impl Provider for MockProvider {
    fn id(&self) -> &str {
        "mock"
    }

    async fn complete(&self, req: &ChatReq) -> Result<ChatResp, AiError> {
        Ok(ChatResp { model: req.model.clone(), parts: self.answer.clone()? })
    }

    fn stream(&self, _req: &ChatReq) -> BoxStream<'_, Result<Delta, AiError>> {
        let items: Vec<Result<Delta, AiError>> = match &self.answer {
            Ok(parts) => parts.iter().map(|p| Ok(match p {
                Part::Text { text } => Delta::Text(text.clone()),
                other => Delta::Part(other.clone()),
            })).collect(),
            Err(e) => vec![Err(e.clone())],
        };
        stream::iter(items).boxed()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{Message, Role};
    use serde_json::json;

    fn req() -> ChatReq {
        ChatReq { model: "m".into(), messages: vec![Message { role: Role::User, parts: vec![Part::Text { text: "hi".into() }] }], tools: vec![], schema: None }
    }

    #[tokio::test]
    async fn mock_completes_and_streams_through_the_trait() {
        let call = Part::ToolCall { id: "t1".into(), name: "lookup".into(), input: json!({"q": 1}) };
        let p = MockProvider { answer: Ok(vec![Part::Text { text: "ok".into() }, call.clone()]) };
        assert_eq!(p.complete(&req()).await.unwrap().parts.len(), 2);
        let got: Vec<_> = p.stream(&req()).collect().await;
        assert_eq!(got, vec![Ok(Delta::Text("ok".into())), Ok(Delta::Part(call))]);
        let p = MockProvider { answer: Err(AiError::RateLimited("slow down".into())) };
        assert_eq!(p.complete(&req()).await.unwrap_err(), AiError::RateLimited("slow down".into()));
        assert_eq!(p.stream(&req()).collect::<Vec<_>>().await, vec![Err(AiError::RateLimited("slow down".into()))]);
    }

    #[test]
    fn chat_parts_serialise_with_a_type_tag() {
        let v = serde_json::to_value(Part::AttachmentRef { id: "f1".into(), media_type: "application/pdf".into() }).unwrap();
        assert_eq!(v, json!({"type": "attachment_ref", "id": "f1", "media_type": "application/pdf"}));
    }
}
