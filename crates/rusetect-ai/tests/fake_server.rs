//! Each adapter end to end against a local fake provider (axum on a random port): a completion, a stream and an
//! error. The fake answers with the hand-made fixtures in `tests/fixtures`; no real provider is called.
use axum::body::Bytes;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use rusetect_ai::anthropic::Anthropic;
use rusetect_ai::gemini::Gemini;
use rusetect_ai::openai_compat::OpenAiCompat;
use rusetect_ai::{AiError, ChatReq, Delta, Message, Part, Provider, Role, StopReason, Timeouts};
use serde_json::{json, Value};
use std::time::Duration;

const KEY: &str = "test-key-not-real";

fn sse(body: &'static str) -> Response {
    ([("content-type", "text/event-stream")], body).into_response()
}

fn json_body(body: &'static str) -> Response {
    ([("content-type", "application/json")], body).into_response()
}

fn error(status: u16, retry: Option<&str>, body: Value) -> Response {
    let mut r = (StatusCode::from_u16(status).unwrap(), axum::Json(body)).into_response();
    if let Some(s) = retry {
        r.headers_mut().insert("retry-after", s.parse().unwrap());
    }
    r
}

/// The fake provider: checks each adapter's auth header, then answers by path, `model` and `stream`.
async fn fake(uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let req: Value = serde_json::from_slice(&body).unwrap_or_default();
    let header = |k: &str| headers.get(k).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    let path = uri.path();
    let fail = req["model"] == "fail" || path.contains("/models/fail:");
    if path == "/v1/messages" {
        if header("x-api-key") != KEY || header("anthropic-version") != rusetect_ai::anthropic::API_VERSION {
            return error(401, None, json!({"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key"}}));
        }
        return match (fail, req["stream"] == true) {
            (true, _) => error(529, Some("2"), json!({"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}})),
            (_, true) => sse(include_str!("fixtures/anthropic_stream.sse")),
            _ => json_body(include_str!("fixtures/anthropic_message.json")),
        };
    }
    if path.ends_with("/chat/completions") {
        let want = if path.starts_with("/selfhosted") { String::new() } else { format!("Bearer {KEY}") };
        if header("authorization") != want {
            return error(401, None, json!({"error": {"message": "Incorrect API key provided", "type": "invalid_request_error"}}));
        }
        return match (fail, req["stream"] == true) {
            (true, _) => error(429, Some("3"), json!({"error": {"message": "Rate limit reached", "type": "requests", "code": "rate_limit_exceeded"}})),
            (_, true) => sse(include_str!("fixtures/openai_stream.sse")),
            _ => json_body(include_str!("fixtures/openai_chat.json")),
        };
    }
    if path.starts_with("/v1beta/models/") {
        if header("x-goog-api-key") != KEY {
            return error(403, None, json!({"error": {"code": 403, "message": "permission denied", "status": "PERMISSION_DENIED"}}));
        }
        if fail {
            return error(400, None, json!({"error": {"code": 400, "message": "Invalid JSON payload", "status": "INVALID_ARGUMENT"}}));
        }
        return if path.ends_with(":streamGenerateContent") && uri.query() == Some("alt=sse") {
            sse(include_str!("fixtures/gemini_stream.sse"))
        } else {
            json_body(include_str!("fixtures/gemini_generate.json"))
        };
    }
    StatusCode::NOT_FOUND.into_response()
}

async fn serve() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, axum::Router::new().fallback(fake)).await.unwrap() });
    format!("http://{addr}")
}

fn client() -> rusetect_ai::http::Clients {
    rusetect_ai::http::client(Timeouts { connect: Duration::from_secs(2), total: Duration::from_secs(10) }).unwrap()
}

fn req(model: &str) -> ChatReq {
    ChatReq { model: model.into(), messages: vec![Message { role: Role::User, parts: vec![Part::Text { text: "check acct 7".into() }] }], ..Default::default() }
}

/// complete, stream and an error through the `Provider` trait
async fn exercise(p: &dyn Provider, model: &str) -> (Vec<Part>, StopReason, Vec<Delta>, AiError) {
    let resp = p.complete(&req(model)).await.unwrap();
    let deltas: Vec<Delta> = p.stream(&req(model)).map(Result::unwrap).collect().await;
    let err = p.complete(&req("fail")).await.unwrap_err();
    let stream_err: Vec<_> = p.stream(&req("fail")).collect().await;
    assert_eq!(stream_err, [Err(err.clone())], "a stream that fails to start yields the same single error");
    (resp.parts, resp.stop, deltas, err)
}

fn last_two(d: &[Delta]) -> &[Delta] {
    &d[d.len() - 2..]
}

#[tokio::test]
async fn anthropic_end_to_end() {
    let base = serve().await;
    let (parts, stop, deltas, err) = exercise(&Anthropic::new(client(), &base, KEY), "claude-opus-5-5").await;
    assert_eq!((parts.len(), stop), (3, StopReason::ToolUse));
    assert!(matches!(last_two(&deltas), [Delta::Usage(_), Delta::End(StopReason::ToolUse)]));
    assert!(deltas.contains(&Delta::Part(Part::ToolCall { id: "toolu_01A".into(), name: "lookup".into(), input: json!({"acct": "7"}) })));
    assert_eq!(err, AiError::Unavailable("529 <unknown status code>: Overloaded".into(), Some(Duration::from_secs(2))));
    let wrong_key = Anthropic::new(client(), &base, "wrong").complete(&req("claude-opus-5-5")).await;
    assert!(matches!(wrong_key, Err(AiError::Auth(_))));
}

#[tokio::test]
async fn openai_compatible_end_to_end_with_and_without_a_key() {
    let base = serve().await;
    let (parts, stop, deltas, err) = exercise(&OpenAiCompat::new("openai", client(), &format!("{base}/v1"), KEY), "gpt-test").await;
    assert_eq!((parts.len(), stop), (2, StopReason::ToolUse));
    assert!(matches!(last_two(&deltas), [Delta::Usage(_), Delta::End(StopReason::ToolUse)]));
    assert!(matches!(err, AiError::RateLimited(m, Some(d)) if m.contains("Rate limit reached") && d == Duration::from_secs(3)));
    let selfhosted = OpenAiCompat::new("selfhosted", client(), &format!("{base}/selfhosted/v1"), "");
    assert_eq!(selfhosted.complete(&req("llama")).await.unwrap().parts.len(), 2, "no key, no Authorization header");
}

#[tokio::test]
async fn gemini_end_to_end() {
    let base = serve().await;
    let (parts, stop, deltas, err) = exercise(&Gemini::new(client(), &format!("{base}/v1beta"), KEY), "gemini-test").await;
    assert_eq!((parts.len(), stop), (3, StopReason::ToolUse));
    assert_eq!(deltas.last(), Some(&Delta::End(StopReason::EndTurn)));
    assert!(matches!(err, AiError::BadRequest(m) if m.contains("Invalid JSON payload")));
}

#[tokio::test]
async fn an_unreachable_provider_is_unavailable_and_a_slow_one_times_out() {
    let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap();
    let p = Anthropic::new(client(), &format!("http://{closed}"), KEY); // listener dropped: connection refused
    assert!(matches!(p.complete(&req("claude-opus-5-5")).await, Err(AiError::Unavailable(_, None))));
    let slow = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = slow.local_addr().unwrap();
    tokio::spawn(async move {
        let _held = slow.accept().await; // accept, never answer
        tokio::time::sleep(Duration::from_secs(5)).await;
    });
    let quick = rusetect_ai::http::client(Timeouts { connect: Duration::from_secs(1), total: Duration::from_millis(300) }).unwrap();
    let p = Anthropic::new(quick, &format!("http://{addr}"), KEY);
    assert!(matches!(p.complete(&req("claude-opus-5-5")).await, Err(AiError::Timeout(_))));
}

/// One route on a random port; returns its base URL.
async fn serve_one(handler: axum::routing::MethodRouter) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, axum::Router::new().fallback_service(handler)).await.unwrap() });
    format!("http://{addr}")
}

#[tokio::test]
async fn a_redirect_is_not_followed_so_keys_stay_with_the_provider() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    let seen = Arc::new(AtomicUsize::new(0)); // requests to the second server carrying a key header
    let s = seen.clone();
    let other = serve_one(axum::routing::any(move |h: HeaderMap| async move {
        if h.contains_key("x-api-key") || h.contains_key("x-goog-api-key") {
            s.fetch_add(1, Ordering::SeqCst);
        }
        json_body(include_str!("fixtures/anthropic_message.json"))
    })).await;
    let to = other.clone();
    let first = serve_one(axum::routing::any(move |uri: Uri| async move {
        (StatusCode::FOUND, [("location", format!("{to}{}", uri.path_and_query().unwrap()))]).into_response()
    })).await;
    let r = Anthropic::new(client(), &first, KEY).complete(&req("claude-opus-5-5")).await;
    assert!(matches!(r, Err(AiError::BadRequest(m)) if m.starts_with("302")), "a 3xx is an error, not followed");
    let r: Vec<_> = Gemini::new(client(), &format!("{first}/v1beta"), KEY).stream(&req("gemini-test")).collect().await;
    assert!(matches!(&r[..], [Err(AiError::BadRequest(_))]));
    assert_eq!(seen.load(Ordering::SeqCst), 0, "the redirect target never saw a key");
}

#[tokio::test]
async fn an_oversized_answer_or_stream_event_is_refused() {
    let big = serve_one(axum::routing::post(|uri: Uri| async move {
        if uri.path().ends_with(":streamGenerateContent") {
            // one 2 MB event line, past the 1 MB SSE cap
            ([("content-type", "text/event-stream")], format!("data: {}\n\n", "x".repeat(2 << 20))).into_response()
        } else {
            ([("content-type", "application/json")], format!("{{\"pad\": \"{}\"}}", "x".repeat(9 << 20))).into_response()
        }
    })).await;
    let p = Gemini::new(client(), &format!("{big}/v1beta"), KEY);
    assert!(matches!(p.complete(&req("gemini-test")).await, Err(AiError::Unavailable(m, None)) if m.contains("larger than 8 MB")));
    let r: Vec<_> = p.stream(&req("gemini-test")).collect().await;
    assert!(matches!(&r[..], [Err(AiError::Unavailable(m, None))] if m.contains("larger than 1 MB")), "{r:?}");
}

#[tokio::test]
async fn a_stream_may_outlast_the_total_timeout_while_it_keeps_sending() {
    // the fixture in four pieces 150 ms apart: 600 ms in all, past a 400 ms total, never 400 ms silent
    let slow = serve_one(axum::routing::post(|| async {
        let body = include_str!("fixtures/anthropic_stream.sse");
        let pieces: Vec<String> = body.as_bytes().chunks(body.len() / 4 + 1).map(|c| String::from_utf8(c.to_vec()).unwrap()).collect();
        let chunks = futures_util::stream::iter(pieces).then(|p| async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            Ok::<_, std::convert::Infallible>(p)
        });
        ([("content-type", "text/event-stream")], axum::body::Body::from_stream(chunks)).into_response()
    })).await;
    let quick = rusetect_ai::http::client(Timeouts { connect: Duration::from_secs(1), total: Duration::from_millis(400) }).unwrap();
    let p = Anthropic::new(quick, &slow, KEY);
    let deltas: Vec<_> = p.stream(&req("claude-opus-5-5")).collect().await;
    assert_eq!(deltas.last(), Some(&Ok(Delta::End(StopReason::ToolUse))), "{deltas:?}");
    assert!(matches!(p.complete(&req("claude-opus-5-5")).await, Err(AiError::Timeout(_))), "a whole answer keeps the total limit");
}
