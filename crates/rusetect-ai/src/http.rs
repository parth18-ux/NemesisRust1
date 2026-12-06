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

/// Connect and total timeouts of every provider call. `total` covers the whole response, a stream's body included.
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

pub fn client(t: Timeouts) -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder().connect_timeout(t.connect).timeout(t.total).build()
}

/// Send and turn any non-2xx answer into its `AiError` kind.
pub(crate) async fn send(rb: RequestBuilder) -> Result<Response, AiError> {
    let resp = rb.send().await.map_err(net_error)?;
    if resp.status().is_success() {
        return Ok(resp);
    }
    let (status, headers) = (resp.status(), resp.headers().clone());
    let body = resp.text().await.unwrap_or_default();
    Err(status_error(status, &headers, &body))
}

pub(crate) async fn send_json(rb: RequestBuilder) -> Result<Value, AiError> {
    let resp = send(rb).await?;
    resp.json().await.map_err(|e| if e.is_timeout() { net_error(e) } else { AiError::Unavailable(format!("unreadable answer: {e}"), None) })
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

/// Server-Sent Events, fed bytes as they arrive: yields (event name, data) per blank-line-terminated event.
#[derive(Default)]
pub(crate) struct Sse {
    buf: Vec<u8>,
    event: String,
    data: Vec<String>,
}

impl Sse {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<(String, String)> {
        self.buf.extend_from_slice(bytes);
        let mut out = vec![];
        while let Some(nl) = self.buf.iter().position(|b| *b == b'\n') {
            let raw: Vec<u8> = self.buf.drain(..=nl).collect();
            let line = String::from_utf8_lossy(&raw);
            let line = line.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                if !self.data.is_empty() {
                    out.push((std::mem::take(&mut self.event), self.data.join("\n")));
                }
                self.event.clear();
                self.data.clear();
                continue;
            }
            let (field, value) = line.split_once(':').unwrap_or((line, ""));
            let value = value.strip_prefix(' ').unwrap_or(value);
            match field {
                "event" => self.event = value.to_string(),
                "data" => self.data.push(value.to_string()),
                _ => {} // comments (": ...") and id/retry are not used
            }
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
                Some(Ok(bytes)) => sse.push(&bytes).iter().flat_map(|(ev, data)| dec.event(ev, data)).collect(),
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
        assert_eq!(sse.push(b":1}\r\n\r\ndata: one\ndata: two\n\n"), [("a".into(), "{\"x\":1}".into()), (String::new(), "one\ntwo".into())]);
        assert!(sse.push(b"event: no-data\n\n").is_empty(), "an event with no data is not dispatched");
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
