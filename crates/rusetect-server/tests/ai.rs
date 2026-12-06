//! AI gateway routes over HTTP. One test, so its environment changes cannot race another test in this binary.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn call(app: &axum::Router, method: &str, path: &str) -> (StatusCode, Value, String) {
    let r = app.clone().oneshot(Request::builder().method(method).uri(path).body(Body::empty()).unwrap()).await.unwrap();
    let status = r.status();
    let text = String::from_utf8_lossy(&r.into_body().collect().await.unwrap().to_bytes()).to_string();
    (status, serde_json::from_str(&text).unwrap_or(Value::Null), text)
}

#[tokio::test]
async fn ai_status_reports_the_gateway_and_never_shows_a_key() {
    std::env::set_var("RUSETECT_RATE_LIMIT", "1000000");
    for k in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "RUSETECT_AI_SELFHOSTED_URL", "RUSETECT_AI_ROUTES"] {
        std::env::remove_var(k);
    }
    let app = rusetect_server::build_app(rusetect_server::new_shared());
    let (s, v, _) = call(&app, "GET", "/api/v2/ai/status").await;
    assert_eq!((s, &v["configured"], &v["providers"]), (StatusCode::OK, &json!(false), &json!([])), "{v}");
    assert_eq!(v["registry"].as_array().unwrap().len(), 3);
    for (m, p) in [("POST", "/api/v2/ai/chat"), ("GET", "/api/v2/ai/anything/else")] {
        let s = call(&app, m, p).await.0;
        assert_eq!(s, StatusCode::NOT_FOUND, "{m} {p}: unknown AI paths are 404 even before a key is set");
    }

    // a fake key (no request is ever sent with it) turns the gateway on
    std::env::set_var("ANTHROPIC_API_KEY", "sk-test-never-sent-0001");
    std::env::set_var("RUSETECT_AI_ROUTES", r#"{"reasoning":["anthropic:claude-opus-5-5","anthropic:claude-sonnet-5-5"]}"#);
    let app = rusetect_server::build_app(rusetect_server::new_shared());
    let (s, v, text) = call(&app, "GET", "/api/v2/ai/status").await;
    assert_eq!((s, &v["configured"], &v["providers"]), (StatusCode::OK, &json!(true), &json!(["anthropic"])));
    assert_eq!(v["routes"], json!({"reasoning": ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5-5"]}));
    assert!(!text.contains("sk-test-never-sent-0001"), "{text}");
    assert_eq!(call(&app, "POST", "/api/v2/ai/chat").await.0, StatusCode::NOT_FOUND);

    // a route the registry cannot serve is dropped and listed; start-up still succeeds, so fraud scoring stays up
    std::env::set_var("RUSETECT_AI_ROUTES", r#"{"fast":["anthropic:claude-opus-9"],"verify":["anthropic:claude-haiku-5-5"]}"#);
    std::env::set_var("RUSETECT_DEMO", "1");
    rusetect_server::check_config().expect("a bad AI route must not stop start-up");
    let app = rusetect_server::build_app(rusetect_server::new_shared());
    let (s, v, text) = call(&app, "GET", "/api/v2/ai/status").await;
    assert_eq!((s, &v["routes"]), (StatusCode::OK, &json!({"verify": ["anthropic:claude-haiku-5-5"]})));
    assert_eq!(v["errors"], json!(["RUSETECT_AI_ROUTES: unknown model anthropic:claude-opus-9 (not in the registry)"]));
    assert!(!text.contains("sk-test-never-sent-0001"), "{text}");
    for k in ["ANTHROPIC_API_KEY", "RUSETECT_AI_ROUTES"] {
        std::env::remove_var(k);
    }
}
