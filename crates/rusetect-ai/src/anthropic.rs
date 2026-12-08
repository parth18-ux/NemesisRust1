//! Anthropic Messages API (`POST /v1/messages`), raw HTTP. Thinking blocks come back as `Part::Opaque` and are
//! replayed unchanged; a `refusal` stop reason is `AiError::Refused`; no sampling parameters are sent (the pinned API
//! version rejects them) and no `thinking` field (current models think adaptively by default).
use crate::http::{self, as_text, bad_json, check_tool_choice, strict_ok, unresolved, Decoder};
use crate::provider::{AiError, ChatReq, ChatResp, Delta, Part, Provider, Role, StopReason, ToolChoice, Usage};
use futures_util::future::BoxFuture;
use futures_util::stream::{self, BoxStream, StreamExt};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

pub const PROVIDER: &str = "anthropic";
pub const BASE_URL: &str = "https://api.anthropic.com";
/// pinned API version; a newer one is a deliberate change (it can change request rules)
pub const API_VERSION: &str = "2026-10-21";

pub struct Anthropic {
    http: http::Clients,
    base: String,
    key: String,
}

impl Anthropic {
    pub fn new(http: http::Clients, base: &str, key: &str) -> Self {
        Anthropic { http, base: base.trim_end_matches('/').to_string(), key: key.to_string() }
    }

    fn post(&self, body: &Value) -> reqwest::RequestBuilder {
        self.http.pick(body["stream"] == true).post(format!("{}/v1/messages", self.base)).header("x-api-key", &self.key).header("anthropic-version", API_VERSION).json(body)
    }
}

fn block(part: &Part) -> Result<Option<Value>, AiError> {
    Ok(Some(match part {
        Part::Text { text } => json!({"type": "text", "text": text}),
        Part::ToolCall { id, name, input } => json!({"type": "tool_use", "id": id, "name": name, "input": input}),
        Part::ToolResult { id, content, is_error } => json!({"type": "tool_result", "tool_use_id": id, "content": as_text(content), "is_error": is_error}),
        Part::Inline { media_type, data } => {
            let kind = if media_type == "application/pdf" { "document" } else if media_type.starts_with("image/") { "image" } else { return Err(unresolved(part)) };
            json!({"type": kind, "source": {"type": "base64", "media_type": media_type, "data": data}})
        }
        Part::Opaque { provider, data } if provider == PROVIDER => data.clone(),
        Part::Opaque { .. } => return Ok(None), // another provider's block; the router drops these too
        other => return Err(unresolved(other)),
    }))
}

pub(crate) fn body(req: &ChatReq, stream: bool) -> Result<Value, AiError> {
    check_tool_choice(PROVIDER, req)?;
    let mut system = vec![];
    let mut messages = vec![];
    for m in &req.messages {
        if m.role == Role::System {
            system.extend(m.parts.iter().map(block).collect::<Result<Vec<_>, _>>()?.into_iter().flatten());
            continue;
        }
        let content: Vec<Value> = m.parts.iter().map(block).collect::<Result<Vec<_>, _>>()?.into_iter().flatten().collect();
        messages.push(json!({"role": if m.role == Role::User { "user" } else { "assistant" }, "content": content}));
    }
    let mut b = Map::new();
    b.insert("model".into(), json!(req.model));
    // the skill's defaults: room to think without hitting HTTP timeouts on a non-streamed call
    b.insert("max_tokens".into(), json!(req.max_tokens.unwrap_or(if stream { 64000 } else { 16000 })));
    if !system.is_empty() {
        b.insert("system".into(), json!(system));
    }
    b.insert("messages".into(), json!(messages));
    if !req.tools.is_empty() {
        let tools: Vec<Value> = req.tools.iter().map(|t| json!({"name": t.name, "description": t.description, "input_schema": t.input_schema, "strict": strict_ok(&t.input_schema)})).collect();
        b.insert("tools".into(), json!(tools));
    }
    match &req.tool_choice {
        ToolChoice::None => b.insert("tool_choice".into(), json!({"type": "none"})),
        ToolChoice::Any => b.insert("tool_choice".into(), json!({"type": "any"})),
        ToolChoice::Tool { name } => b.insert("tool_choice".into(), json!({"type": "tool", "name": name})),
        _ => None,
    };
    if let Some(schema) = &req.schema {
        // Anthropic structured outputs need additionalProperties:false on every object; refuse here rather than take a 400
        if !strict_ok(schema) {
            return Err(AiError::BadRequest("Anthropic structured output needs a closed schema: every object sets additionalProperties:false and lists its properties in required".into()));
        }
        b.insert("output_config".into(), json!({"format": {"type": "json_schema", "schema": schema}}));
    }
    if stream {
        b.insert("stream".into(), json!(true));
    }
    Ok(Value::Object(b))
}

fn refusal(v: &Value) -> AiError {
    let d = &v["stop_details"];
    AiError::Refused(d["explanation"].as_str().or(d["category"].as_str()).unwrap_or("stop_reason refusal").to_string())
}

fn stop(reason: &str) -> StopReason {
    match reason {
        "end_turn" => StopReason::EndTurn,
        "max_tokens" => StopReason::MaxTokens,
        "tool_use" => StopReason::ToolUse,
        other => StopReason::Other(other.to_string()),
    }
}

fn part(b: &Value) -> Part {
    match b["type"].as_str() {
        Some("text") => Part::Text { text: b["text"].as_str().unwrap_or_default().to_string() },
        Some("tool_use") => Part::ToolCall { id: b["id"].as_str().unwrap_or_default().into(), name: b["name"].as_str().unwrap_or_default().into(), input: b["input"].clone() },
        // thinking, redacted_thinking and anything newer: replayed as received
        _ => Part::Opaque { provider: PROVIDER.into(), data: b.clone() },
    }
}

pub(crate) fn parse(v: &Value) -> Result<ChatResp, AiError> {
    if v["stop_reason"] == "refusal" {
        return Err(refusal(v));
    }
    Ok(ChatResp {
        model: v["model"].as_str().unwrap_or_default().into(),
        parts: v["content"].as_array().into_iter().flatten().map(part).collect(),
        stop: stop(v["stop_reason"].as_str().unwrap_or("end_turn")),
        usage: Usage { input_tokens: v["usage"]["input_tokens"].as_u64().unwrap_or(0), output_tokens: v["usage"]["output_tokens"].as_u64().unwrap_or(0) },
    })
}

fn stream_error(e: &Value) -> AiError {
    let msg = e["message"].as_str().unwrap_or_default().to_string();
    match e["type"].as_str() {
        Some("rate_limit_error") => AiError::RateLimited(msg, None),
        Some("overloaded_error" | "api_error") => AiError::Unavailable(msg, None),
        Some("authentication_error" | "permission_error") => AiError::Auth(msg),
        Some("timeout_error") => AiError::Timeout(msg),
        _ => AiError::BadRequest(msg),
    }
}

/// Streaming state: open blocks by index (a tool call's JSON or a thinking block being assembled).
#[derive(Default)]
pub(crate) struct Stream {
    blocks: BTreeMap<u64, (Value, String)>,
    usage: Usage,
    stop: StopReason,
}

impl Decoder for Stream {
    fn event(&mut self, _event: &str, data: &str) -> Vec<Result<Delta, AiError>> {
        let v: Value = match serde_json::from_str(data) {
            Ok(v) => v,
            Err(e) => return vec![Err(bad_json(e))],
        };
        let idx = v["index"].as_u64().unwrap_or(0);
        match v["type"].as_str().unwrap_or_default() {
            "message_start" => self.usage.input_tokens = v["message"]["usage"]["input_tokens"].as_u64().unwrap_or(0),
            "content_block_start" => {
                let b = v["content_block"].clone();
                if b["type"] == "text" {
                    let t = b["text"].as_str().unwrap_or_default();
                    return if t.is_empty() { vec![] } else { vec![Ok(Delta::Text(t.into()))] };
                }
                self.blocks.insert(idx, (b, String::new()));
            }
            "content_block_delta" => {
                let d = &v["delta"];
                match (d["type"].as_str().unwrap_or_default(), self.blocks.get_mut(&idx)) {
                    ("text_delta", _) => return vec![Ok(Delta::Text(d["text"].as_str().unwrap_or_default().into()))],
                    ("input_json_delta", Some((b, json))) => {
                        let frag = d["partial_json"].as_str().unwrap_or_default();
                        json.push_str(frag);
                        return vec![Ok(Delta::ToolInput { id: b["id"].as_str().unwrap_or_default().into(), json: frag.into() })];
                    }
                    ("thinking_delta", Some((b, _))) => {
                        let t = format!("{}{}", b["thinking"].as_str().unwrap_or_default(), d["thinking"].as_str().unwrap_or_default());
                        b["thinking"] = json!(t);
                    }
                    ("signature_delta", Some((b, _))) => b["signature"] = d["signature"].clone(),
                    _ => {} // citations and future delta kinds
                }
            }
            "content_block_stop" => {
                if let Some((mut b, json)) = self.blocks.remove(&idx) {
                    if b["type"] == "tool_use" {
                        b["input"] = if json.is_empty() { json!({}) } else { serde_json::from_str(&json).unwrap_or(Value::String(json)) };
                    }
                    return vec![Ok(Delta::Part(part(&b)))];
                }
            }
            "message_delta" => {
                if v["delta"]["stop_reason"] == "refusal" {
                    return vec![Err(refusal(&v["delta"]))];
                }
                if let Some(r) = v["delta"]["stop_reason"].as_str() {
                    self.stop = stop(r);
                }
                self.usage.output_tokens = v["usage"]["output_tokens"].as_u64().unwrap_or(self.usage.output_tokens);
                return vec![Ok(Delta::Usage(self.usage))];
            }
            "message_stop" => return vec![Ok(Delta::End(self.stop.clone()))],
            "error" => return vec![Err(stream_error(&v["error"]))],
            _ => {} // ping and future events
        }
        vec![]
    }
}

impl Provider for Anthropic {
    fn id(&self) -> &str {
        PROVIDER
    }

    fn complete<'a>(&'a self, req: &'a ChatReq) -> BoxFuture<'a, Result<ChatResp, AiError>> {
        Box::pin(async move { parse(&http::send_json(self.post(&body(req, false)?)).await?) })
    }

    fn stream<'a>(&'a self, req: &'a ChatReq) -> BoxStream<'a, Result<Delta, AiError>> {
        match body(req, true) {
            Ok(b) => http::sse_stream(Box::pin(http::send(self.post(&b))), Stream::default()),
            Err(e) => stream::iter([Err(e)]).boxed(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::tests::run;
    use crate::provider::{Message, Tool};

    fn req(model: &str) -> ChatReq {
        ChatReq {
            model: model.into(),
            messages: vec![
                Message { role: Role::System, parts: vec![Part::Text { text: "be brief".into() }] },
                Message { role: Role::User, parts: vec![Part::Text { text: "look up acct 7".into() }, Part::Inline { media_type: "image/png".into(), data: "iVBO".into() }] },
                Message { role: Role::Assistant, parts: vec![
                    Part::Opaque { provider: "anthropic".into(), data: json!({"type": "thinking", "thinking": "", "signature": "sig"}) },
                    Part::Opaque { provider: "gemini".into(), data: json!({"x": 1}) },
                    Part::ToolCall { id: "toolu_1".into(), name: "lookup".into(), input: json!({"acct": 7}) }] },
                Message { role: Role::User, parts: vec![Part::ToolResult { id: "toolu_1".into(), content: json!({"risk": 0.9}), is_error: false }] },
            ],
            tools: vec![Tool { name: "lookup".into(), description: "find an account".into(), input_schema: json!({"type": "object"}) },
                        Tool { name: "flag".into(), description: "flag an account".into(), input_schema: json!({"type": "object",
                            "properties": {"acct": {"type": "string"}}, "required": ["acct"], "additionalProperties": false}) }],
            schema: Some(json!({"type": "object", "properties": {}, "required": [], "additionalProperties": false})),
            ..Default::default()
        }
    }

    #[test]
    fn request_json_follows_the_messages_api() {
        let b = body(&req("claude-opus-5-5"), false).unwrap();
        assert_eq!(b["system"], json!([{"type": "text", "text": "be brief"}]));
        assert_eq!(b["max_tokens"], 16000);
        assert_eq!(b["messages"][0]["content"][1], json!({"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "iVBO"}}));
        assert_eq!(b["messages"][1]["content"], json!([{"type": "thinking", "thinking": "", "signature": "sig"},
            {"type": "tool_use", "id": "toolu_1", "name": "lookup", "input": {"acct": 7}}]), "own thinking replayed, Gemini's dropped");
        assert_eq!(b["messages"][2]["content"][0], json!({"type": "tool_result", "tool_use_id": "toolu_1", "content": "{\"risk\":0.9}", "is_error": false}));
        assert_eq!((&b["tools"][0]["strict"], &b["tools"][1]["strict"]), (&json!(false), &json!(true)), "strict only for a closed schema");
        assert_eq!(b["output_config"], json!({"format": {"type": "json_schema", "schema": {"type": "object", "properties": {}, "required": [], "additionalProperties": false}}}));
        assert!(b.get("tool_choice").is_none() && b.get("temperature").is_none() && b.get("stream").is_none());
        assert_eq!(body(&req("claude-opus-5-5"), true).unwrap()["stream"], true);
    }

    #[test]
    fn forced_tool_choice_only_where_the_registry_allows_it() {
        let forced = |m: &str| body(&ChatReq { tool_choice: ToolChoice::Tool { name: "lookup".into() }, ..req(m) }, false);
        assert!(matches!(forced("claude-opus-5-5"), Err(AiError::BadRequest(_))));
        assert!(matches!(forced("claude-sonnet-5-5"), Err(AiError::BadRequest(_))));
        assert_eq!(forced("claude-haiku-5-5").unwrap()["tool_choice"], json!({"type": "tool", "name": "lookup"}));
        let r = ChatReq { messages: vec![Message { role: Role::User, parts: vec![Part::AttachmentRef { id: "f1".into(), media_type: "image/png".into() }] }], ..req("claude-opus-5-5") };
        assert!(matches!(body(&r, false), Err(AiError::BadRequest(_))), "an unresolved attachment is refused");
        let open = ChatReq { schema: Some(json!({"type": "object"})), ..req("claude-opus-5-5") };
        assert!(matches!(body(&open, false), Err(AiError::BadRequest(m)) if m.contains("closed schema")), "an open output schema is refused up front");
    }

    #[test]
    fn response_fixture_parses_with_thinking_as_opaque() {
        let v: Value = serde_json::from_str(include_str!("../tests/fixtures/anthropic_message.json")).unwrap();
        let r = parse(&v).unwrap();
        assert_eq!(r.stop, StopReason::ToolUse);
        assert_eq!(r.usage, Usage { input_tokens: 412, output_tokens: 96 });
        assert!(matches!(&r.parts[0], Part::Opaque { provider, data } if provider == "anthropic" && data["signature"] == "EqQBCkgIARABGAIi"));
        assert_eq!(r.parts[1], Part::Text { text: "Checking the account.".into() });
        assert_eq!(r.parts[2], Part::ToolCall { id: "toolu_01A".into(), name: "lookup".into(), input: json!({"acct": "7"}) });
        let refused = json!({"stop_reason": "refusal", "stop_details": {"type": "refusal", "category": "cyber", "explanation": null}, "content": []});
        assert_eq!(parse(&refused), Err(AiError::Refused("cyber".into())));
    }

    #[test]
    fn stream_fixture_yields_text_tool_input_thinking_usage_and_end() {
        let got = run(include_str!("../tests/fixtures/anthropic_stream.sse"), Stream::default());
        let got: Vec<Delta> = got.into_iter().map(Result::unwrap).collect();
        let thinking = Part::Opaque { provider: "anthropic".into(), data: json!({"type": "thinking", "thinking": "Check the account first.", "signature": "EqQBCkgIARABGAIi"}) };
        assert_eq!(got, [
            Delta::Part(thinking),
            Delta::Text("Checking".into()), Delta::Text(" the account.".into()),
            Delta::ToolInput { id: "toolu_01A".into(), json: "{\"acct\":".into() }, Delta::ToolInput { id: "toolu_01A".into(), json: " \"7\"}".into() },
            Delta::Part(Part::ToolCall { id: "toolu_01A".into(), name: "lookup".into(), input: json!({"acct": "7"}) }),
            Delta::Usage(Usage { input_tokens: 412, output_tokens: 96 }),
            Delta::End(StopReason::ToolUse),
        ]);
        let err = run("event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n", Stream::default());
        assert_eq!(err, [Err(AiError::Unavailable("Overloaded".into(), None))]);
        let refusal = "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"refusal\",\"stop_details\":{\"category\":\"bio\"}},\"usage\":{\"output_tokens\":3}}\n\n";
        assert_eq!(run(refusal, Stream::default()), [Err(AiError::Refused("bio".into()))]);
        assert!(matches!(run("event: ping\ndata: {\"type\":\"ping\"}\n\n", Stream::default())[..], [Err(AiError::Unavailable(_, None))]), "a cut stream is an error");
    }
}
