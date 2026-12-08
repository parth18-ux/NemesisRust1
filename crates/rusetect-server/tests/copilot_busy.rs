//! The per-key cap on copilot turns, over HTTP: 429 copilot_busy, and a place is given back after an error and after the
//! client disconnects mid provider call. Own file (own process): it sets the analyst keys.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use futures_util::future::BoxFuture;
use futures_util::stream::{self, BoxStream, StreamExt};
use http_body_util::BodyExt;
use rusetect_ai::mock::MockProvider;
use rusetect_ai::{AiError, ChatReq, ChatResp, Delta, Profile, Provider, Registry, Router, Target};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tower::ServiceExt;

const KEY: &str = "analyst-key-0123456789";

/// A provider whose call never answers, like a slow model.
struct Hang;

impl Provider for Hang {
    fn id(&self) -> &str {
        "anthropic"
    }
    fn complete<'a>(&'a self, _: &'a ChatReq) -> BoxFuture<'a, Result<ChatResp, AiError>> {
        Box::pin(futures_util::future::pending())
    }
    fn stream<'a>(&'a self, _: &'a ChatReq) -> BoxStream<'a, Result<Delta, AiError>> {
        stream::pending().boxed()
    }
}

fn post(app: &axum::Router) -> impl std::future::Future<Output = axum::response::Response> {
    let body = json!({"message": "hi", "context": {"page": "alerts"}});
    let r = Request::post("/api/v2/ai/copilot").header("content-type", "application/json").header("x-analyst-key", KEY)
        .header("x-nonce", format!("{:032x}", rand::random::<u128>())).body(Body::from(body.to_string())).unwrap();
    let app = app.clone();
    async move { app.oneshot(r).await.unwrap() }
}

fn app_with(p: Arc<dyn Provider>) -> axum::Router {
    std::env::set_var("RUSETECT_ANALYST_KEYS", r#"{"analyst-key-0123456789": {"analyst": "asha", "role": "analyst"}}"#);
    std::env::set_var("RUSETECT_RATE_LIMIT", "1000000");
    let caps = json!({"stream": true, "structured": true, "tools": true, "forced_tool_choice": false, "image": false, "pdf": false, "citations": false});
    let models = json!([{"provider": "anthropic", "model": "claude-opus-5-5", "caps": caps, "context": 1000000, "max_out": 128000}]);
    let reg: &'static Registry = Box::leak(Box::new(Registry::parse(&models.to_string()).unwrap()));
    let routes = BTreeMap::from([(Profile::Reasoning, vec![Target { provider: "anthropic".into(), model: "claude-opus-5-5".into() }])]);
    let router = Router::new(BTreeMap::from([("anthropic".to_string(), p)]), reg, routes, None, None);
    let shared = rusetect_server::new_shared();
    shared.state.lock().unwrap().ai_router = Some(Arc::new(router));
    rusetect_server::build_app(shared)
}

#[tokio::test]
async fn a_third_turn_is_busy_and_a_dropped_client_frees_its_place_mid_call() {
    let app = app_with(Arc::new(Hang));
    let (a, b) = (post(&app).await, post(&app).await);
    assert_eq!((a.status(), b.status()), (StatusCode::OK, StatusCode::OK));
    let c = post(&app).await;
    assert_eq!(c.status(), StatusCode::TOO_MANY_REQUESTS);
    let body: Value = serde_json::from_slice(&c.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body["code"], "copilot_busy");
    // both clients disconnect while the provider is still thinking
    drop((a, b));
    let mut freed = false;
    for _ in 0..50 {
        if post(&app).await.status() == StatusCode::OK {
            freed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(freed, "the turn loop stopped and gave its place back");
}

#[tokio::test]
async fn a_failed_turn_gives_its_place_back() {
    let app = app_with(Arc::new(MockProvider::new("anthropic", vec![Err(AiError::Unavailable("down".into(), None))])));
    for i in 0..4 {
        let r = post(&app).await;
        assert_eq!(r.status(), StatusCode::OK, "turn {i} is not refused: earlier failed turns left no count behind");
        let text = String::from_utf8_lossy(&r.into_body().collect().await.unwrap().to_bytes()).into_owned();
        assert!(text.contains("event: error"), "{text}");
    }
}
