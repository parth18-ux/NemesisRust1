//! Gemini API: `POST {base}/models/{model}:generateContent` and `:streamGenerateContent?alt=sse`, key in
//! `x-goog-api-key`. Schemas go as JSON Schema (`parametersJsonSchema`, `responseJsonSchema`), since the neutral
//! request carries JSON Schema. A part's `thoughtSignature` must be sent back with that part: it is kept as a
//! `Part::Opaque` placed just before the part it belongs to, and reattached on the next request.
use crate::http::{self, bad_json, check_tool_choice, unresolved, Decoder};
use crate::provider::{AiError, ChatReq, ChatResp, Delta, Part, Provider, Role, StopReason, ToolChoice, Usage};
use futures_util::future::BoxFuture;
use futures_util::stream::{self, BoxStream, StreamExt};
use serde_json::{json, Map, Value};

pub const PROVIDER: &str = "gemini";
pub const BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta";
/// prefix of the tool-call ids made up for calls Gemini returned without one; never sent back
const MADE_UP: &str = "gemini-call-";

pub struct Gemini {
    http: http::Clients,
    base: String,
    key: String,
}

impl Gemini {
    pub fn new(http: http::Clients, base: &str, key: &str) -> Self {
        Gemini { http, base: base.trim_end_matches('/').to_string(), key: key.to_string() }
    }

    fn post(&self, model: &str, stream: bool, body: &Value) -> reqwest::RequestBuilder {
        let method = if stream { "streamGenerateContent?alt=sse" } else { "generateContent" };
        self.http.pick(stream).post(format!("{}/models/{model}:{method}", self.base)).header("x-goog-api-key", &self.key).json(body)
    }
}

/// `{key: {..fields, "id": id}}`, leaving out an id this adapter made up
fn call_part(key: &str, mut fields: Value, id: &str) -> Value {
    if !id.starts_with(MADE_UP) {
        fields["id"] = json!(id);
    }
    json!({key: fields})
}

fn parts(req: &ChatReq, m: &crate::provider::Message) -> Result<Vec<Value>, AiError> {
    let mut out = vec![];
    let mut signature: Option<Value> = None;
    for p in &m.parts {
        let mut v = match p {
            Part::Text { text } => json!({"text": text}),
            Part::Inline { media_type, data } => json!({"inline_data": {"mime_type": media_type, "data": data}}),
            Part::ToolCall { id, name, input } => call_part("functionCall", json!({"name": name, "args": input}), id),
            Part::ToolResult { id, content, is_error } => {
                let name = req.messages.iter().flat_map(|m| &m.parts).find_map(|p| match p {
                    Part::ToolCall { id: cid, name, .. } if cid == id => Some(name),
                    _ => None,
                }).ok_or_else(|| AiError::BadRequest(format!("tool result {id} has no matching tool call (Gemini needs its name)")))?;
                // functionResponse.response must be an object
                let response = if *is_error { json!({"error": content}) } else if content.is_object() { content.clone() } else { json!({"result": content}) };
                call_part("functionResponse", json!({"name": name, "response": response}), id)
            }
            Part::Opaque { provider, data } if provider == PROVIDER => {
                if data.as_object().is_some_and(|o| o.len() == 1 && o.contains_key("thoughtSignature")) {
                    signature = Some(data["thoughtSignature"].clone());
                    continue;
                }
                data.clone()
            }
            Part::Opaque { .. } => continue,
            other => return Err(unresolved(other)),
        };
        if let Some(sig) = signature.take() {
            v["thoughtSignature"] = sig;
        }
        out.push(v);
    }
    Ok(out)
}

pub(crate) fn body(req: &ChatReq) -> Result<Value, AiError> {
    check_tool_choice(PROVIDER, req)?;
    let (mut system, mut contents) = (vec![], vec![]);
    for m in &req.messages {
        let ps = parts(req, m)?;
        match m.role {
            Role::System => system.extend(ps),
            Role::User => contents.push(json!({"role": "user", "parts": ps})),
            Role::Assistant => contents.push(json!({"role": "model", "parts": ps})),
        }
    }
    let mut b = Map::new();
    b.insert("contents".into(), json!(contents));
    if !system.is_empty() {
        b.insert("systemInstruction".into(), json!({"parts": system}));
    }
    if !req.tools.is_empty() {
        let decls: Vec<Value> = req.tools.iter().map(|t| json!({"name": t.name, "description": t.description, "parametersJsonSchema": t.input_schema})).collect();
        b.insert("tools".into(), json!([{"functionDeclarations": decls}]));
    }
    let mode = match &req.tool_choice {
        ToolChoice::None => Some(json!({"mode": "NONE"})),
        ToolChoice::Any => Some(json!({"mode": "ANY"})),
        ToolChoice::Tool { name } => Some(json!({"mode": "ANY", "allowedFunctionNames": [name]})),
        _ => None,
    };
    if let Some(m) = mode {
        b.insert("toolConfig".into(), json!({"functionCallingConfig": m}));
    }
    let mut gen = Map::new();
    if let Some(n) = req.max_tokens {
        gen.insert("maxOutputTokens".into(), json!(n));
    }
    if let Some(schema) = &req.schema {
        gen.insert("responseMimeType".into(), json!("application/json"));
        gen.insert("responseJsonSchema".into(), schema.clone());
    }
    if !gen.is_empty() {
        b.insert("generationConfig".into(), Value::Object(gen));
    }
    Ok(Value::Object(b))
}

/// Parts of one response chunk, numbering made-up call ids from `calls`; `Err` when the prompt or answer was blocked.
fn chunk(v: &Value, calls: &mut usize) -> Result<(Vec<Part>, Option<StopReason>), AiError> {
    if let Some(r) = v["promptFeedback"]["blockReason"].as_str() {
        return Err(AiError::Refused(format!("prompt blocked: {r}")));
    }
    let cand = &v["candidates"][0];
    let mut out = vec![];
    for p in cand["content"]["parts"].as_array().into_iter().flatten() {
        if p["thought"] == true {
            out.push(Part::Opaque { provider: PROVIDER.into(), data: p.clone() });
            continue;
        }
        if let Some(sig) = p.get("thoughtSignature") {
            out.push(Part::Opaque { provider: PROVIDER.into(), data: json!({"thoughtSignature": sig}) });
        }
        if let Some(t) = p["text"].as_str() {
            out.push(Part::Text { text: t.into() });
        } else if let Some(fc) = p.get("functionCall") {
            *calls += 1;
            let id = fc["id"].as_str().map(str::to_string).unwrap_or_else(|| format!("{MADE_UP}{calls}"));
            out.push(Part::ToolCall { id, name: fc["name"].as_str().unwrap_or_default().into(), input: fc["args"].clone() });
        } else if p.get("thoughtSignature").is_none() || p.as_object().is_some_and(|o| o.len() > 1) {
            out.push(Part::Opaque { provider: PROVIDER.into(), data: p.clone() }); // anything newer, replayed as received
        }
    }
    let stop = match cand["finishReason"].as_str() {
        None => None,
        Some("STOP") => Some(StopReason::EndTurn),
        Some("MAX_TOKENS") => Some(StopReason::MaxTokens),
        Some(r @ ("SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" | "SPII" | "IMAGE_SAFETY")) => return Err(AiError::Refused(format!("finishReason {r}"))),
        Some(other) => Some(StopReason::Other(other.into())),
    };
    Ok((out, stop))
}

fn usage(u: &Value) -> Usage {
    let n = |k: &str| u[k].as_u64().unwrap_or(0);
    Usage { input_tokens: n("promptTokenCount"), output_tokens: n("candidatesTokenCount") + n("thoughtsTokenCount") }
}

/// Gemini says STOP after a function call; the neutral reason is ToolUse.
fn tool_use(stop: StopReason, called: bool) -> StopReason {
    if called && stop == StopReason::EndTurn { StopReason::ToolUse } else { stop }
}

pub(crate) fn parse(v: &Value) -> Result<ChatResp, AiError> {
    let mut calls = 0;
    let (parts, stop) = chunk(v, &mut calls)?;
    Ok(ChatResp { model: v["modelVersion"].as_str().unwrap_or_default().into(), parts, stop: tool_use(stop.unwrap_or_default(), calls > 0), usage: usage(&v["usageMetadata"]) })
}

#[derive(Default)]
pub(crate) struct Stream {
    calls: usize,
    usage: Option<Usage>,
    stop: Option<StopReason>,
}

impl Decoder for Stream {
    fn event(&mut self, _event: &str, data: &str) -> Vec<Result<Delta, AiError>> {
        let v: Value = match serde_json::from_str(data) {
            Ok(v) => v,
            Err(e) => return vec![Err(bad_json(e))],
        };
        if v.get("error").is_some() {
            return vec![Err(AiError::Unavailable(v["error"]["message"].as_str().unwrap_or("stream error").into(), None))];
        }
        if v["usageMetadata"].is_object() {
            self.usage = Some(usage(&v["usageMetadata"]));
        }
        match chunk(&v, &mut self.calls) {
            Err(e) => vec![Err(e)],
            Ok((parts, stop)) => {
                self.stop = stop.or(self.stop.take());
                parts.into_iter().map(|p| Ok(match p {
                    Part::Text { text } => Delta::Text(text),
                    other => Delta::Part(other),
                })).collect()
            }
        }
    }

    /// Gemini has no end event: the body closes after the chunk carrying `finishReason`.
    fn finish(&mut self) -> Vec<Result<Delta, AiError>> {
        match self.stop.take() {
            Some(s) => self.usage.map(|u| Ok(Delta::Usage(u))).into_iter().chain([Ok(Delta::End(tool_use(s, self.calls > 0)))]).collect(),
            None => vec![Err(AiError::Unavailable("the stream ended without a finishReason".into(), None))],
        }
    }
}

impl Provider for Gemini {
    fn id(&self) -> &str {
        PROVIDER
    }

    fn complete<'a>(&'a self, req: &'a ChatReq) -> BoxFuture<'a, Result<ChatResp, AiError>> {
        Box::pin(async move { parse(&http::send_json(self.post(&req.model, false, &body(req)?)).await?) })
    }

    fn stream<'a>(&'a self, req: &'a ChatReq) -> BoxStream<'a, Result<Delta, AiError>> {
        match body(req) {
            Ok(b) => http::sse_stream(Box::pin(http::send(self.post(&req.model, true, &b))), Stream::default()),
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
    fn request_json_follows_generate_content_and_replays_signatures() {
        let sig = Part::Opaque { provider: "gemini".into(), data: json!({"thoughtSignature": "c2ln"}) };
        let req = ChatReq {
            model: "gemini-test".into(),
            messages: vec![
                Message { role: Role::System, parts: vec![Part::Text { text: "be brief".into() }] },
                Message { role: Role::User, parts: vec![Part::Text { text: "what is this?".into() }, Part::Inline { media_type: "application/pdf".into(), data: "JVBE".into() }] },
                Message { role: Role::Assistant, parts: vec![sig, Part::ToolCall { id: "gemini-call-1".into(), name: "lookup".into(), input: json!({"acct": 7}) }] },
                Message { role: Role::User, parts: vec![Part::ToolResult { id: "gemini-call-1".into(), content: json!("risk 0.9"), is_error: false }] },
            ],
            tools: vec![Tool { name: "lookup".into(), description: "find".into(), input_schema: json!({"type": "object"}) }],
            schema: Some(json!({"type": "object"})),
            max_tokens: Some(256),
            ..Default::default()
        };
        let b = body(&req).unwrap();
        assert_eq!(b["systemInstruction"], json!({"parts": [{"text": "be brief"}]}));
        assert_eq!(b["contents"], json!([
            {"role": "user", "parts": [{"text": "what is this?"}, {"inline_data": {"mime_type": "application/pdf", "data": "JVBE"}}]},
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "args": {"acct": 7}}, "thoughtSignature": "c2ln"}]},
            {"role": "user", "parts": [{"functionResponse": {"name": "lookup", "response": {"result": "risk 0.9"}}}]},
        ]));
        assert_eq!(b["tools"], json!([{"functionDeclarations": [{"name": "lookup", "description": "find", "parametersJsonSchema": {"type": "object"}}]}]));
        assert_eq!(b["generationConfig"], json!({"maxOutputTokens": 256, "responseMimeType": "application/json", "responseJsonSchema": {"type": "object"}}));
        let orphan = ChatReq { messages: vec![req.messages[3].clone()], ..req };
        assert!(matches!(body(&orphan), Err(AiError::BadRequest(_))));
    }

    #[test]
    fn response_and_stream_fixtures_parse() {
        let v: Value = serde_json::from_str(include_str!("../tests/fixtures/gemini_generate.json")).unwrap();
        let r = parse(&v).unwrap();
        assert_eq!((r.stop.clone(), r.usage), (StopReason::ToolUse, Usage { input_tokens: 90, output_tokens: 30 }));
        assert_eq!(r.parts, [
            Part::Text { text: "Checking.".into() },
            Part::Opaque { provider: "gemini".into(), data: json!({"thoughtSignature": "c2ln"}) },
            Part::ToolCall { id: "gemini-call-1".into(), name: "lookup".into(), input: json!({"acct": "7"}) },
        ]);
        let got: Vec<Delta> = run(include_str!("../tests/fixtures/gemini_stream.sse"), Stream::default()).into_iter().map(Result::unwrap).collect();
        assert_eq!(got, [
            Delta::Text("Checking".into()), Delta::Text(" the account.".into()),
            Delta::Usage(Usage { input_tokens: 90, output_tokens: 12 }),
            Delta::End(StopReason::EndTurn),
        ]);
        let blocked = json!({"promptFeedback": {"blockReason": "SAFETY"}});
        assert_eq!(parse(&blocked), Err(AiError::Refused("prompt blocked: SAFETY".into())));
        let cut = "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"Hi\"}]}}]}\n\n";
        assert!(matches!(&run(cut, Stream::default())[..], [Ok(Delta::Text(_)), Err(AiError::Unavailable(_, None))]));
    }
}
