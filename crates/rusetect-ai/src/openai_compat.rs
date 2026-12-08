//! OpenAI Chat Completions (`POST {base}/chat/completions`). The same adapter serves OpenAI and any self-hosted
//! server that speaks this API (`RUSETECT_AI_SELFHOSTED_URL`, which then ends in `/v1`); only the provider name, the
//! base URL and the optional key differ.
use crate::http::{self, as_text, bad_json, check_tool_choice, strict_ok, unresolved, Decoder};
use crate::provider::{AiError, ChatReq, ChatResp, Delta, Part, Provider, Role, StopReason, ToolChoice, Usage};
use futures_util::future::BoxFuture;
use futures_util::stream::{self, BoxStream, StreamExt};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

pub const BASE_URL: &str = "https://api.openai.com/v1";

pub struct OpenAiCompat {
    provider: &'static str,
    http: http::Clients,
    base: String,
    key: String,
}

impl OpenAiCompat {
    /// `provider` is the registry name (`openai` or `selfhosted`); an empty `key` sends no Authorization header.
    pub fn new(provider: &'static str, http: http::Clients, base: &str, key: &str) -> Self {
        OpenAiCompat { provider, http, base: base.trim_end_matches('/').to_string(), key: key.to_string() }
    }

    fn post(&self, body: &Value) -> reqwest::RequestBuilder {
        let rb = self.http.pick(body["stream"] == true).post(format!("{}/chat/completions", self.base)).json(body);
        if self.key.is_empty() { rb } else { rb.bearer_auth(&self.key) }
    }
}

fn data_url(media_type: &str, data: &str) -> String {
    format!("data:{media_type};base64,{data}")
}

/// One neutral message becomes one or more Chat Completions messages (each tool result is its own `tool` message).
fn messages(m: &crate::provider::Message, out: &mut Vec<Value>) -> Result<(), AiError> {
    let mut content = vec![];
    let mut calls = vec![];
    for p in &m.parts {
        match p {
            Part::Text { text } => content.push(json!({"type": "text", "text": text})),
            Part::Inline { media_type, data } if media_type.starts_with("image/") => {
                content.push(json!({"type": "image_url", "image_url": {"url": data_url(media_type, data)}}))
            }
            Part::Inline { media_type, data } if media_type == "application/pdf" => {
                content.push(json!({"type": "file", "file": {"filename": "attachment.pdf", "file_data": data_url(media_type, data)}}))
            }
            Part::ToolCall { id, name, input } => calls.push(json!({"id": id, "type": "function", "function": {"name": name, "arguments": input.to_string()}})),
            Part::ToolResult { id, content: c, .. } => out.push(json!({"role": "tool", "tool_call_id": id, "content": as_text(c)})),
            Part::Opaque { .. } => {} // nothing of another provider's is replayable here
            other => return Err(unresolved(other)),
        }
    }
    let role = match m.role {
        Role::System => "system",
        Role::User => "user",
        Role::Assistant => "assistant",
    };
    // plain text as a string: the form every compatible server accepts
    let text_only = content.iter().all(|c| c["type"] == "text");
    let content = if text_only { json!(content.iter().map(|c| c["text"].as_str().unwrap_or_default()).collect::<Vec<_>>().join("")) } else { json!(content) };
    if !calls.is_empty() {
        out.push(json!({"role": role, "content": if content == "" { Value::Null } else { content }, "tool_calls": calls}));
    } else if content != "" {
        out.push(json!({"role": role, "content": content}));
    }
    Ok(())
}

pub(crate) fn body(provider: &str, req: &ChatReq, stream: bool) -> Result<Value, AiError> {
    check_tool_choice(provider, req)?;
    let mut msgs = vec![];
    for m in &req.messages {
        messages(m, &mut msgs)?;
    }
    let mut b = Map::new();
    b.insert("model".into(), json!(req.model));
    b.insert("messages".into(), json!(msgs));
    if let Some(n) = req.max_tokens {
        b.insert("max_completion_tokens".into(), json!(n));
    }
    if !req.tools.is_empty() {
        let tools: Vec<Value> = req.tools.iter()
            .map(|t| json!({"type": "function", "function": {"name": t.name, "description": t.description, "parameters": t.input_schema, "strict": strict_ok(&t.input_schema)}}))
            .collect();
        b.insert("tools".into(), json!(tools));
    }
    match &req.tool_choice {
        ToolChoice::None => b.insert("tool_choice".into(), json!("none")),
        ToolChoice::Any => b.insert("tool_choice".into(), json!("required")),
        ToolChoice::Tool { name } => b.insert("tool_choice".into(), json!({"type": "function", "function": {"name": name}})),
        _ => None,
    };
    if let Some(schema) = &req.schema {
        b.insert("response_format".into(), json!({"type": "json_schema", "json_schema": {"name": "answer", "schema": schema, "strict": strict_ok(schema)}}));
    }
    if stream {
        b.insert("stream".into(), json!(true));
        b.insert("stream_options".into(), json!({"include_usage": true}));
    }
    Ok(Value::Object(b))
}

/// `content_filter` is a refusal; the rest map to the neutral reasons.
fn stop(reason: &str) -> Result<StopReason, AiError> {
    Ok(match reason {
        "stop" => StopReason::EndTurn,
        "length" => StopReason::MaxTokens,
        "tool_calls" | "function_call" => StopReason::ToolUse,
        "content_filter" => return Err(AiError::Refused("finish_reason content_filter".into())),
        other => StopReason::Other(other.to_string()),
    })
}

fn usage(u: &Value) -> Usage {
    Usage { input_tokens: u["prompt_tokens"].as_u64().unwrap_or(0), output_tokens: u["completion_tokens"].as_u64().unwrap_or(0) }
}

fn call(id: &str, name: &str, args: &str) -> Part {
    let input = if args.trim().is_empty() { json!({}) } else { serde_json::from_str(args).unwrap_or(Value::String(args.into())) };
    Part::ToolCall { id: id.into(), name: name.into(), input }
}

pub(crate) fn parse(v: &Value) -> Result<ChatResp, AiError> {
    let choice = &v["choices"][0];
    let msg = &choice["message"];
    if let Some(r) = msg["refusal"].as_str() {
        return Err(AiError::Refused(r.into()));
    }
    let mut parts = vec![];
    if let Some(t) = msg["content"].as_str().filter(|t| !t.is_empty()) {
        parts.push(Part::Text { text: t.into() });
    }
    for c in msg["tool_calls"].as_array().into_iter().flatten() {
        parts.push(call(c["id"].as_str().unwrap_or_default(), c["function"]["name"].as_str().unwrap_or_default(), c["function"]["arguments"].as_str().unwrap_or_default()));
    }
    Ok(ChatResp {
        model: v["model"].as_str().unwrap_or_default().into(),
        parts,
        stop: stop(choice["finish_reason"].as_str().unwrap_or("stop"))?,
        usage: usage(&v["usage"]),
    })
}

/// Streaming state: tool calls by index (id, name, arguments so far), the refusal text, the finish reason.
#[derive(Default)]
pub(crate) struct Stream {
    calls: BTreeMap<u64, (String, String, String)>,
    refusal: String,
    stop: Option<StopReason>,
}

impl Stream {
    fn end(&mut self) -> Vec<Result<Delta, AiError>> {
        if !self.refusal.is_empty() {
            return vec![Err(AiError::Refused(std::mem::take(&mut self.refusal)))];
        }
        match self.stop.take() {
            Some(s) => vec![Ok(Delta::End(s))],
            None => vec![Err(AiError::Unavailable("the stream ended without a finish_reason".into(), None))],
        }
    }
}

impl Decoder for Stream {
    fn event(&mut self, _event: &str, data: &str) -> Vec<Result<Delta, AiError>> {
        if data.trim() == "[DONE]" {
            return self.end();
        }
        let v: Value = match serde_json::from_str(data) {
            Ok(v) => v,
            Err(e) => return vec![Err(bad_json(e))],
        };
        if v.get("error").is_some_and(|e| !e.is_null()) {
            return vec![Err(AiError::Unavailable(v["error"]["message"].as_str().unwrap_or("stream error").into(), None))];
        }
        let mut out = vec![];
        for choice in v["choices"].as_array().into_iter().flatten() {
            let d = &choice["delta"];
            if let Some(t) = d["content"].as_str().filter(|t| !t.is_empty()) {
                out.push(Ok(Delta::Text(t.into())));
            }
            if let Some(r) = d["refusal"].as_str() {
                self.refusal.push_str(r);
            }
            for tc in d["tool_calls"].as_array().into_iter().flatten() {
                let slot = self.calls.entry(tc["index"].as_u64().unwrap_or(0)).or_default();
                if let Some(id) = tc["id"].as_str() {
                    slot.0 = id.into();
                }
                if let Some(n) = tc["function"]["name"].as_str() {
                    slot.1.push_str(n);
                }
                if let Some(a) = tc["function"]["arguments"].as_str().filter(|a| !a.is_empty()) {
                    slot.2.push_str(a);
                    out.push(Ok(Delta::ToolInput { id: slot.0.clone(), json: a.into() }));
                }
            }
            if let Some(r) = choice["finish_reason"].as_str() {
                out.extend(std::mem::take(&mut self.calls).into_values().map(|(id, name, args)| Ok(Delta::Part(call(&id, &name, &args)))));
                match stop(r) {
                    Ok(s) => self.stop = Some(s),
                    Err(e) => out.push(Err(e)),
                }
            }
        }
        if v["usage"].is_object() {
            out.push(Ok(Delta::Usage(usage(&v["usage"]))));
        }
        out
    }

    /// some compatible servers close the body without `[DONE]`
    fn finish(&mut self) -> Vec<Result<Delta, AiError>> {
        self.end()
    }
}

impl Provider for OpenAiCompat {
    fn id(&self) -> &str {
        self.provider
    }

    fn complete<'a>(&'a self, req: &'a ChatReq) -> BoxFuture<'a, Result<ChatResp, AiError>> {
        Box::pin(async move { parse(&http::send_json(self.post(&body(self.provider, req, false)?)).await?) })
    }

    fn stream<'a>(&'a self, req: &'a ChatReq) -> BoxStream<'a, Result<Delta, AiError>> {
        match body(self.provider, req, true) {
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

    #[test]
    fn request_json_follows_chat_completions() {
        let req = ChatReq {
            model: "gpt-test".into(),
            messages: vec![
                Message { role: Role::System, parts: vec![Part::Text { text: "be brief".into() }] },
                Message { role: Role::User, parts: vec![Part::Text { text: "what is this?".into() }, Part::Inline { media_type: "image/png".into(), data: "iVBO".into() }] },
                Message { role: Role::Assistant, parts: vec![Part::Opaque { provider: "anthropic".into(), data: json!({}) },
                    Part::ToolCall { id: "call_1".into(), name: "lookup".into(), input: json!({"acct": 7}) }] },
                Message { role: Role::User, parts: vec![Part::ToolResult { id: "call_1".into(), content: json!("risk 0.9"), is_error: false }, Part::Text { text: "and?".into() }] },
            ],
            tools: vec![Tool { name: "lookup".into(), description: "find".into(), input_schema: json!({"type": "object"}) }],
            schema: Some(json!({"type": "object"})),
            max_tokens: Some(500),
            ..Default::default()
        };
        let b = body("openai", &req, true).unwrap();
        assert_eq!(b["messages"], json!([
            {"role": "system", "content": "be brief"},
            {"role": "user", "content": [{"type": "text", "text": "what is this?"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBO"}}]},
            {"role": "assistant", "content": null, "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": "{\"acct\":7}"}}]},
            {"role": "tool", "tool_call_id": "call_1", "content": "risk 0.9"},
            {"role": "user", "content": "and?"},
        ]));
        assert_eq!(b["tools"][0], json!({"type": "function", "function": {"name": "lookup", "description": "find", "parameters": {"type": "object"}, "strict": false}}));
        assert_eq!(b["response_format"]["json_schema"], json!({"name": "answer", "schema": {"type": "object"}, "strict": false}));
        let closed = json!({"type": "object", "properties": {"acct": {"type": "string"}}, "required": ["acct"], "additionalProperties": false});
        let strict = ChatReq { tools: vec![Tool { name: "lookup".into(), description: "find".into(), input_schema: closed.clone() }], schema: Some(closed), ..req.clone() };
        let sb = body("openai", &strict, false).unwrap();
        assert_eq!((&sb["tools"][0]["function"]["strict"], &sb["response_format"]["json_schema"]["strict"]), (&json!(true), &json!(true)));
        assert_eq!((b["max_completion_tokens"].as_u64(), b["stream_options"]["include_usage"].as_bool()), (Some(500), Some(true)));
        let forced = ChatReq { tool_choice: ToolChoice::Any, ..req };
        assert!(matches!(body("openai", &forced, false), Err(AiError::BadRequest(_))), "no openai model in the registry allows forced tool choice yet");
    }

    #[test]
    fn response_and_stream_fixtures_parse() {
        let v: Value = serde_json::from_str(include_str!("../tests/fixtures/openai_chat.json")).unwrap();
        let r = parse(&v).unwrap();
        assert_eq!((r.stop.clone(), r.usage), (StopReason::ToolUse, Usage { input_tokens: 82, output_tokens: 17 }));
        assert_eq!(r.parts, [Part::Text { text: "Checking.".into() }, Part::ToolCall { id: "call_abc".into(), name: "lookup".into(), input: json!({"acct": "7"}) }]);
        let got: Vec<Delta> = run(include_str!("../tests/fixtures/openai_stream.sse"), Stream::default()).into_iter().map(Result::unwrap).collect();
        assert_eq!(got, [
            Delta::Text("Checking".into()), Delta::Text(".".into()),
            Delta::ToolInput { id: "call_abc".into(), json: "{\"acct\":".into() }, Delta::ToolInput { id: "call_abc".into(), json: "\"7\"}".into() },
            Delta::Part(Part::ToolCall { id: "call_abc".into(), name: "lookup".into(), input: json!({"acct": "7"}) }),
            Delta::Usage(Usage { input_tokens: 82, output_tokens: 17 }),
            Delta::End(StopReason::ToolUse),
        ]);
        let refused = json!({"choices": [{"message": {"content": null, "refusal": "I can't help with that."}, "finish_reason": "stop"}]});
        assert_eq!(parse(&refused), Err(AiError::Refused("I can't help with that.".into())));
        let refused = "data: {\"choices\":[{\"delta\":{\"refusal\":\"No.\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
        assert_eq!(run(refused, Stream::default()), [Err(AiError::Refused("No.".into()))]);
    }
}
