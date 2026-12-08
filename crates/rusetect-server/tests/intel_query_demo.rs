//! The intel query in demo mode (RUSETECT_DEMO=1, the published demo keys): the result is labelled synthetic. Own file (own
//! process): it sets the environment.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use rusetect_ai::mock::MockProvider;
use rusetect_ai::{Part, Profile, Provider, Registry, Router, Target};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use tower::ServiceExt;

#[tokio::test]
async fn a_demo_query_is_labelled_synthetic() {
    std::env::remove_var("RUSETECT_ANALYST_KEYS");
    std::env::set_var("RUSETECT_DEMO", "1");
    std::env::set_var("RUSETECT_RATE_LIMIT", "1000000");
    let caps = json!({"stream": true, "structured": true, "tools": true, "forced_tool_choice": false, "image": false, "pdf": false, "citations": false});
    let models = json!([{"provider": "anthropic", "model": "claude-opus-5-5", "caps": caps, "context": 1000000, "max_out": 128000}]);
    let reg: &'static Registry = Box::leak(Box::new(Registry::parse(&models.to_string()).unwrap()));
    let text = |v: Value| vec![Part::Text { text: v.to_string() }];
    let p = Arc::new(MockProvider::new("anthropic", vec![
        Ok(text(json!({"steps": [{"endpoint": "alerts", "id": null, "params": {}}], "unavailable": []}))),
        Ok(text(json!({"statements": []}))),
    ]));
    let routes = BTreeMap::from([(Profile::Reasoning, vec![Target { provider: "anthropic".into(), model: "claude-opus-5-5".into() }])]);
    let shared = rusetect_server::new_shared();
    shared.state.lock().unwrap().ai_router = Some(Arc::new(Router::new(BTreeMap::from([("anthropic".to_string(), p as Arc<dyn Provider>)]), reg, routes, None, None)));
    let app = rusetect_server::build_app(shared);
    let r = Request::post("/api/v2/ai/intel/query").header("content-type", "application/json").header("x-analyst-key", "demo-analyst-1")
        .header("x-nonce", format!("{:032x}", rand::random::<u128>())).body(Body::from(json!({"question": "what is open?", "scope": {}}).to_string())).unwrap();
    let r = app.oneshot(r).await.unwrap();
    let st = r.status();
    let v: Value = serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["synthetic"], true, "{v}");
    assert!(v["limitations"].as_array().unwrap().iter().any(|l| l.as_str().unwrap().contains("synthetic demonstration data")), "{v}");
}
