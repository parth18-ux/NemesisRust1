//! What the provider adapters share: the HTTP client with its timeouts, a small Server-Sent Events parser, the
//! stream driver, and the mapping of HTTP failures to `AiError` kinds.
use crate::provider::{AiError, ChatReq, Delta, Part, ToolChoice};
use crate::registry::Registry;
use futures_util::future::{self, BoxFuture};
use futures_util::stream::{self, BoxStream, Stream, StreamExt};
use reqwest::header::HeaderMap;
use reqwest::{RequestBuilder, Response, StatusCode};
use serde_json::Value;
use std::time::Duration;

/// Connect and total timeouts of every provider call. `total` bounds a whole non-streamed answer; for a stream it is
/// the longest silence allowed between chunks, so a long stream that keeps sending is never cut off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Timeouts {
    pub connect: Duration,
    pub total: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Timeouts { connect: Duration::from_secs(10), total: Duration::from_secs(600) }
    }
}

/// Largest answer read whole, and largest SSE line or event: a misbehaving server cannot exhaust memory.
pub(crate) const MAX_BODY: usize = 8 << 20;
pub(crate) const MAX_EVENT: usize = 1 << 20;

/// The two HTTP clients the adapters share: reqwest's read timeout also bounds the wait for response headers, so a
/// non-streamed call (headers come with the whole answer) needs a total timeout and a stream an idle one.
#[derive(Clone)]
pub struct Clients {
    call: reqwest::Client,
    stream: reqwest::Client,
}

impl Clients {
    pub(crate) fn pick(&self, stream: bool) -> &reqwest::Client {
        if stream { &self.stream } else { &self.call }
    }
}

/// Redirects are never followed: `x-api-key` and `x-goog-api-key` would go to whatever host a redirect names.
pub fn client(t: Timeouts) -> Result<Clients, reqwest::Error> {
    let base = || reqwest::Client::builder().connect_timeout(t.connect).redirect(reqwest::redirect::Policy::none());
    Ok(Clients { call: base().timeout(t.total).build()?, stream: base().read_timeout(t.total).build()? })
}

/// Send and turn any non-2xx answer into its `AiError` kind.
pub(crate) async fn send(rb: RequestBuilder) -> Result<Response, AiError> {
    let resp = rb.send().await.map_err(net_error)?;
    if resp.status().is_success() {
        return Ok(resp);
    }
    let (status, headers) = (resp.status(), resp.headers().clone());
    let body = read_capped(resp).await.map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    Err(status_error(status, &headers, &body))
}

pub(crate) async fn send_json(rb: RequestBuilder) -> Result<Value, AiError> {
    let body = read_capped(send(rb).await?).await?;
    serde_json::from_slice(&body).map_err(|e| AiError::Unavailable(format!("unreadable answer: {e}"), None))
}

/// The whole body, or `Unavailable` once it passes `MAX_BODY`.
async fn read_capped(mut resp: Response) -> Result<Vec<u8>, AiError> {
    let mut buf = vec![];
    while let Some(chunk) = resp.chunk().await.map_err(net_error)? {
        if buf.len() + chunk.len() > MAX_BODY {
            return Err(too_large("answer", MAX_BODY));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn too_large(what: &str, max: usize) -> AiError {
    AiError::Unavailable(format!("{what} larger than {} MB", max >> 20), None)
}

pub(crate) fn net_error(e: reqwest::Error) -> AiError {
    if e.is_timeout() {
        AiError::Timeout(e.to_string())
    } else {
        AiError::Unavailable(e.to_string(), None)
    }
}

/// All three providers put a readable message at `error.message`; otherwise keep the start of the body.
fn message(status: StatusCode, body: &str) -> String {
    let parsed: Option<Value> = serde_json::from_str(body).ok();
    let msg = parsed.as_ref().and_then(|v| v["error"]["message"].as_str()).map(str::to_string)
        .unwrap_or_else(|| body.chars().take(300).collect());
    format!("{status}: {msg}")
}

pub(crate) fn status_error(status: StatusCode, headers: &HeaderMap, body: &str) -> AiError {
    // shortcut: only the delay-seconds form of retry-after is read, not the HTTP-date form
    let retry = headers.get("retry-after").and_then(|v| v.to_str().ok()?.trim().parse().ok()).map(Duration::from_secs);
    let msg = message(status, body);
    match status.as_u16() {
        429 => AiError::RateLimited(msg, retry),
        401 | 403 => AiError::Auth(msg),
        408 => AiError::Timeout(msg),
        500.. => AiError::Unavailable(msg, retry), // 529 is Anthropic's "overloaded"
        _ => AiError::BadRequest(msg),
    }
}

/// Server-Sent Events, fed bytes as they arrive: yields (event name, data) per blank-line-terminated event, and an
/// error (last) once a line or an event's data passes `MAX_EVENT`.
#[derive(Default)]
pub(crate) struct Sse {
    buf: Vec<u8>,
    event: String,
    data: Vec<String>,
    size: usize,
}

impl Sse {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<Result<(String, String), AiError>> {
        self.buf.extend_from_slice(bytes);
        let mut out = vec![];
        while let Some(nl) = self.buf.iter().position(|b| *b == b'\n') {
            let raw: Vec<u8> = self.buf.drain(..=nl).collect();
            let line = String::from_utf8_lossy(&raw);
            let line = line.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                if !self.data.is_empty() {
                    out.push(Ok((std::mem::take(&mut self.event), self.data.join("\n"))));
                }
                self.event.clear();
                self.data.clear();
                self.size = 0;
                continue;
            }
            let (field, value) = line.split_once(':').unwrap_or((line, ""));
            let value = value.strip_prefix(' ').unwrap_or(value);
            match field {
                "event" => self.event = value.to_string(),
                "data" => {
                    self.size += value.len();
                    if self.size > MAX_EVENT {
                        out.push(Err(too_large("stream event", MAX_EVENT)));
                        return out;
                    }
                    self.data.push(value.to_string())
                }
                _ => {} // comments (": ...") and id/retry are not used
            }
        }
        if self.buf.len() > MAX_EVENT {
            out.push(Err(too_large("stream line", MAX_EVENT)));
        }
        out
    }
}

/// A provider's stream decoder: turns one SSE event into deltas. An `Err` or `Delta::End` ends the stream.
pub(crate) trait Decoder: Send {
    fn event(&mut self, event: &str, data: &str) -> Vec<Result<Delta, AiError>>;
    /// the body closed without an end event
    fn finish(&mut self) -> Vec<Result<Delta, AiError>> {
        vec![Err(AiError::Unavailable("the stream ended before its end event".into(), None))]
    }
}

pub(crate) fn bad_json(e: serde_json::Error) -> AiError {
    AiError::Unavailable(format!("unreadable stream event: {e}"), None)
}

/// Run an SSE request and decode it; nothing follows the first error or end.
pub(crate) fn sse_stream<'a, D: Decoder + 'a>(send: BoxFuture<'a, Result<Response, AiError>>, dec: D) -> BoxStream<'a, Result<Delta, AiError>> {
    stream::once(async move { send.await.map(|r| (r, dec)) })
        .flat_map(|r| match r {
            Ok((resp, dec)) => decode(resp.bytes_stream().map(|c| c.map(|b| b.to_vec()).map_err(net_error)), dec),
            Err(e) => stream::iter([Err(e)]).boxed(),
        })
        .boxed()
}

/// Decode a body of byte chunks; split out of `sse_stream` so tests can feed fixture files.
pub(crate) fn decode<'a, D: Decoder + 'a>(body: impl Stream<Item = Result<Vec<u8>, AiError>> + Send + 'a, dec: D) -> BoxStream<'a, Result<Delta, AiError>> {
    body.map(Some).chain(stream::iter([None]))
        .scan((Sse::default(), dec, false), |(sse, dec, done), chunk| {
            if *done {
                return future::ready(None);
            }
            let mut items: Vec<Result<Delta, AiError>> = match chunk {
                Some(Ok(bytes)) => sse.push(&bytes).into_iter().flat_map(|r| match r {
                    Ok((ev, data)) => dec.event(&ev, &data),
                    Err(e) => vec![Err(e)],
                }).collect(),
                Some(Err(e)) => vec![Err(e)],
                None => dec.finish(),
            };
            if let Some(end) = items.iter().position(|i| matches!(i, Err(_) | Ok(Delta::End(_)))) {
                items.truncate(end + 1);
                *done = true;
            }
            future::ready(Some(stream::iter(items)))
        })
        .flatten()
        .boxed()
}

/// Forced tool choice only where the registry says the model accepts it (Claude Opus and Sonnet 5.5 answer 400);
/// refused here, before any request, rather than silently relaxed to `auto`.
pub(crate) fn check_tool_choice(provider: &str, req: &ChatReq) -> Result<(), AiError> {
    if matches!(req.tool_choice, ToolChoice::Any | ToolChoice::Tool { .. })
        && !Registry::embedded().get(provider, &req.model).is_some_and(|m| m.caps.forced_tool_choice)
    {
        return Err(AiError::BadRequest(format!("{provider}:{} does not support a forced tool_choice", req.model)));
    }
    Ok(())
}

pub(crate) fn unresolved(part: &Part) -> AiError {
    AiError::BadRequest(match part {
        Part::AttachmentRef { id, .. } => format!("attachment {id} must be resolved to inline data before it is sent"),
        Part::Inline { media_type, .. } => format!("this provider cannot take {media_type} attachments"),
        other => format!("this provider cannot take {other:?}"),
    })
}

/// Strict mode (Anthropic and OpenAI tools, OpenAI `response_format`) takes only a closed schema: every object has
/// `additionalProperties: false` and all its properties in `required`. `strict` is sent only for such a schema; this
/// check walks every nested value, so it can only err towards leaving `strict` out.
pub(crate) fn strict_ok(s: &Value) -> bool {
    match s {
        Value::Object(o) => {
            let is_object = |t: &Value| *t == "object" || t.as_array().is_some_and(|a| a.iter().any(|x| *x == "object"));
            let closed = || {
                let required = o.get("required").and_then(Value::as_array);
                o.get("additionalProperties") == Some(&Value::Bool(false))
                    && o.get("properties").and_then(Value::as_object).into_iter().flat_map(|p| p.keys())
                        .all(|k| required.is_some_and(|r| r.iter().any(|x| x == k.as_str())))
            };
            (!(o.contains_key("properties") || o.get("type").is_some_and(is_object)) || closed()) && o.values().all(strict_ok)
        }
        Value::Array(a) => a.iter().all(strict_ok),
        _ => true,
    }
}

/// A tool result's content as the text the providers expect.
pub(crate) fn as_text(v: &Value) -> String {
    v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Run a fixture body through a decoder, split into small chunks so events straddle chunk boundaries.
    pub fn run<D: Decoder + 'static>(body: &str, dec: D) -> Vec<Result<Delta, AiError>> {
        let chunks: Vec<Result<Vec<u8>, AiError>> = body.as_bytes().chunks(7).map(|c| Ok(c.to_vec())).collect();
        tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(decode(stream::iter(chunks), dec).collect())
    }

    #[test]
    fn sse_parser_handles_split_lines_crlf_comments_and_multiline_data() {
        let mut sse = Sse::default();
        assert!(sse.push(b": a comment\r\nevent: a\r\ndata: {\"x\"").is_empty());
        assert_eq!(sse.push(b":1}\r\n\r\ndata: one\ndata: two\n\n"), [Ok(("a".into(), "{\"x\":1}".into())), Ok((String::new(), "one\ntwo".into()))]);
        assert!(sse.push(b"event: no-data\n\n").is_empty(), "an event with no data is not dispatched");
    }

    #[test]
    fn sse_parser_caps_line_and_event_size() {
        let big = |n: usize| vec![b'x'; n];
        let mut sse = Sse::default();
        assert!(sse.push(&[b"data: ".as_slice(), &big(MAX_EVENT - 6)].concat()).is_empty(), "exactly the cap is allowed");
        assert_eq!(sse.push(b"x"), [Err(too_large("stream line", MAX_EVENT))], "a line with no end past the cap");
        // many small lines of one event add up
        let line = [b"data: ".as_slice(), &big(MAX_EVENT / 2), b"\n"].concat();
        let got = Sse::default().push(&[line.as_slice(), &line, &line, b"\n"].concat());
        assert_eq!(got, [Err(too_large("stream event", MAX_EVENT))]);
    }

    #[test]
    fn strict_only_for_a_closed_schema() {
        let closed = serde_json::json!({"type": "object", "additionalProperties": false, "required": ["acct", "tags"],
            "properties": {"acct": {"type": "string"}, "tags": {"type": "array", "items": {"type": "object", "properties": {"t": {"type": "string"}}, "required": ["t"], "additionalProperties": false}}}});
        assert!(strict_ok(&closed));
        for loose in [serde_json::json!({"type": "object"}),
                      serde_json::json!({"type": "object", "additionalProperties": false, "properties": {"a": {}}}),
                      serde_json::json!({"type": ["object", "null"]}),
                      serde_json::json!({"type": "object", "additionalProperties": false, "required": [], "properties": {}, "$defs": {"x": {"type": "object"}}})] {
            assert!(!strict_ok(&loose), "{loose}");
        }
    }

    #[test]
    fn statuses_map_to_error_kinds_with_retry_after() {
        let mut h = HeaderMap::new();
        h.insert("retry-after", "7".parse().unwrap());
        let body = r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#;
        assert_eq!(status_error(StatusCode::from_u16(529).unwrap(), &h, body), AiError::Unavailable("529 <unknown status code>: Overloaded".into(), Some(Duration::from_secs(7))));
        assert!(matches!(status_error(StatusCode::TOO_MANY_REQUESTS, &h, "slow"), AiError::RateLimited(m, Some(d)) if m.ends_with("slow") && d.as_secs() == 7));
        assert!(matches!(status_error(StatusCode::UNAUTHORIZED, &HeaderMap::new(), ""), AiError::Auth(_)));
        assert!(matches!(status_error(StatusCode::BAD_REQUEST, &HeaderMap::new(), ""), AiError::BadRequest(_)));
        assert!(matches!(status_error(StatusCode::SERVICE_UNAVAILABLE, &HeaderMap::new(), ""), AiError::Unavailable(_, None)));
    }
}
