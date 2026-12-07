//! The supervisor's AI route configuration (`GET/PUT /api/v2/ai/config`) and the router's part of `/api/v2/ai/status`,
//! in memory and with Redis. One test, so its environment changes cannot race another test in this binary. Configured
//! keys (demo mode refuses the PUT: tests/demo_ingress.rs). No request ever reaches a provider.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::process::{Command, Stdio};
use tower::ServiceExt;

const SUPERVISOR: &str = "supervisor-key-0123456789";
const KEYS: &str = r#"{"viewer-key-0123456789": {"analyst": "ops.view", "role": "viewer"}, "analyst-key-0123456789": {"analyst": "asha", "role": "analyst"},
    "supervisor-key-0123456789": {"analyst": "meera", "role": "supervisor"}}"#;
const FAKE_KEY: &str = "sk-test-never-sent-0002";

async fn call(app: &axum::Router, method: &str, path: &str, key: Option<&str>, nonce: Option<&str>, body: Option<Value>) -> (StatusCode, Value, String) {
    let mut b = Request::builder().method(method).uri(path).header("content-type", "application/json");
    if let Some(k) = key {
        b = b.header("x-analyst-key", k);
    }
    if let Some(n) = nonce {
        b = b.header("x-nonce", n);
    }
    let r = app.clone().oneshot(b.body(body.map(|v| Body::from(v.to_string())).unwrap_or_else(Body::empty)).unwrap()).await.unwrap();
    let status = r.status();
    let text = String::from_utf8_lossy(&r.into_body().collect().await.unwrap().to_bytes()).to_string();
    (status, serde_json::from_str(&text).unwrap_or(Value::Null), text)
}

fn put(rev: u64, routes: Value) -> Option<Value> {
    Some(json!({"revision": rev, "routes": routes}))
}

#[tokio::test]
async fn ai_config_is_for_a_supervisor_with_a_nonce_and_is_ledgered() {
    std::env::set_var("RUSETECT_RATE_LIMIT", "1000000");
    for k in ["OPENAI_API_KEY", "GEMINI_API_KEY", "RUSETECT_AI_SELFHOSTED_URL", "RUSETECT_AI_DAILY_TOKENS"] {
        std::env::remove_var(k);
    }
    std::env::set_var("RUSETECT_ANALYST_KEYS", KEYS);
    std::env::set_var("ANTHROPIC_API_KEY", FAKE_KEY);
    std::env::set_var("RUSETECT_AI_ROUTES", r#"{"fast":["anthropic:claude-haiku-5-5"]}"#);
    let shared = rusetect_server::new_shared();
    let app = rusetect_server::build_app(shared.clone());
    let cfg = "/api/v2/ai/config";

    // role
    assert_eq!(call(&app, "GET", cfg, None, None, None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(call(&app, "GET", cfg, Some("analyst-key-0123456789"), None, None).await.0, StatusCode::FORBIDDEN);
    assert_eq!(call(&app, "PUT", cfg, Some("viewer-key-0123456789"), Some("nonce-0001"), put(0, json!({}))).await.0, StatusCode::FORBIDDEN);
    let (s, v, _) = call(&app, "GET", cfg, Some(SUPERVISOR), None, None).await;
    assert_eq!((s, &v["revision"], &v["routes"], &v["store"], &v["persisted"]),
               (StatusCode::OK, &json!(0), &json!({"fast": ["anthropic:claude-haiku-5-5"]}), &json!("memory"), &json!(false)), "{v}");
    assert!(v["note"].as_str().unwrap().contains("lost on restart"), "memory only, and it says so");

    // nonce, validation, revision
    let next = json!({"fast": ["anthropic:claude-haiku-5-5", "anthropic:claude-sonnet-5-5"], "verify": ["anthropic:claude-opus-5-5"]});
    assert_eq!(call(&app, "PUT", cfg, Some(SUPERVISOR), None, put(0, next.clone())).await.0, StatusCode::CONFLICT, "no nonce");
    let bad = [json!({"fast": ["anthropic:claude-opus-9"]}), json!({"chat": ["anthropic:claude-opus-5-5"]}), json!({"fast": ["openai:gpt-x"]}), json!({"fast": []})];
    for (i, bad) in bad.into_iter().enumerate() {
        let (s, v, _) = call(&app, "PUT", cfg, Some(SUPERVISOR), Some(&format!("nonce-bad-{i}")), put(0, bad.clone())).await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{bad}: {v}");
    }
    let (s, _, _) = call(&app, "PUT", cfg, Some(SUPERVISOR), Some("nonce-extra-1"), Some(json!({"revision": 0, "routes": {}, "daily": 1}))).await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "unknown fields are refused");
    assert_eq!(call(&app, "PUT", cfg, Some(SUPERVISOR), Some("nonce-stale-1"), put(7, next.clone())).await.0, StatusCode::CONFLICT, "stale revision");
    let (s, v, text) = call(&app, "PUT", cfg, Some(SUPERVISOR), Some("nonce-good-1"), put(0, next.clone())).await;
    assert_eq!((s, &v["revision"], &v["routes"], &v["persisted"]), (StatusCode::OK, &json!(1), &next, &json!(false)), "{v}");
    assert!(!text.contains(FAKE_KEY));
    assert_eq!(call(&app, "PUT", cfg, Some(SUPERVISOR), Some("nonce-good-1"), put(1, json!({}))).await.0, StatusCode::CONFLICT, "nonce reuse");

    // the ledger entry: who, revision and a diff of target names
    let (_, audit, audit_text) = call(&app, "GET", "/api/v2/audit", Some(SUPERVISOR), None, None).await;
    let entries = audit["entries"].as_array().unwrap();
    let e = entries.iter().rfind(|e| e["type"] == "ai_config_changed").expect("ai_config_changed");
    assert_eq!((&e["who"], &e["revision"], &e["seq"]), (&json!("meera"), &json!(1), &v["ledger"]["seq"]));
    assert_eq!(e["diff"], json!({"fast": {"from": ["anthropic:claude-haiku-5-5"], "to": ["anthropic:claude-haiku-5-5", "anthropic:claude-sonnet-5-5"]},
                                 "verify": {"from": null, "to": ["anthropic:claude-opus-5-5"]}}));
    assert_eq!(entries.iter().filter(|e| e["type"] == "ai_config_changed").count(), 1, "refused changes are not ledgered");
    assert!(!audit_text.contains(FAKE_KEY) && audit["chain_valid"] == true);

    // status: the router's routes, revision, health and tokens, never the key
    let (s, st, text) = call(&app, "GET", "/api/v2/ai/status", Some(SUPERVISOR), None, None).await;
    assert_eq!((s, &st["config_rev"], &st["routes"]), (StatusCode::OK, &json!(1), &next));
    assert_eq!(st["health"]["anthropic:claude-sonnet-5-5"]["breaker"], "closed");
    assert_eq!((&st["tokens_today"]["total"], &st["budget"]["exhausted"]), (&json!(0), &json!(false)));
    assert!(!text.contains(FAKE_KEY), "{text}");

    // Redis: saved under the prefix with its revision; another instance reads it; a stale write loses
    let Some(redis) = RedisServer::start() else {
        cleanup();
        return;
    };
    let other = rusetect_server::new_shared();
    for sh in [&shared, &other] {
        let mut s = sh.state.lock().unwrap();
        s.live = rusetect_server::live::Live::redis(&redis.1, "aic:").unwrap();
        s.ai_router = rusetect_server::ai_ops::router(s.ai.as_ref(), &s.live);
    }
    let (other_app, routes) = (rusetect_server::build_app(other), json!({"reasoning": ["anthropic:claude-opus-5-5"]}));
    let (s, v, _) = call(&app, "PUT", cfg, Some(SUPERVISOR), Some("nonce-redis-1"), put(0, routes.clone())).await;
    assert_eq!((s, &v["revision"], &v["store"], &v["persisted"], &v["note"]), (StatusCode::OK, &json!(1), &json!("redis"), &json!(true), &Value::Null), "{v}");
    let stored: Value = serde_json::from_str(&redis::cmd("GET").arg("aic:ai:config")
        .query::<String>(&mut redis::Client::open(redis.1.as_str()).unwrap().get_connection().unwrap()).unwrap()).unwrap();
    assert_eq!((&stored["revision"], &stored["routes"], &stored["updated_by"]), (&json!(1), &routes, &json!("meera")));
    let (_, v, _) = call(&other_app, "GET", cfg, Some(SUPERVISOR), None, None).await;
    assert_eq!((&v["revision"], &v["routes"], &v["persisted"]), (&json!(1), &routes, &json!(true)), "the other instance reads Redis");
    assert_eq!(call(&other_app, "PUT", cfg, Some(SUPERVISOR), Some("nonce-redis-2"), put(0, json!({}))).await.0, StatusCode::CONFLICT);
    let (s, v, _) = call(&other_app, "PUT", cfg, Some(SUPERVISOR), Some("nonce-redis-3"), put(1, json!({}))).await;
    assert_eq!((s, &v["revision"], &v["routes"]), (StatusCode::OK, &json!(2), &json!({})));
    assert_eq!(call(&app, "GET", "/api/v2/ai/status", Some(SUPERVISOR), None, None).await.1["config_rev"], 2, "status syncs from Redis");

    // Redis restarts without persistence while this instance is at revision 3: a PUT at revision 0 takes effect
    assert_eq!(call(&app, "PUT", cfg, Some(SUPERVISOR), Some("nonce-redis-4"), put(2, json!({}))).await.1["revision"], 3);
    redis::cmd("FLUSHALL").query::<()>(&mut redis::Client::open(redis.1.as_str()).unwrap().get_connection().unwrap()).unwrap();
    let (s, v, _) = call(&app, "PUT", cfg, Some(SUPERVISOR), Some("nonce-redis-5"), put(0, routes.clone())).await;
    assert_eq!((s, &v["revision"], &v["routes"]), (StatusCode::OK, &json!(1), &routes), "{v}");
    assert_eq!(call(&app, "GET", "/api/v2/ai/status", Some(SUPERVISOR), None, None).await.1["routes"], routes, "the new routes are in force");
    cleanup();
}

fn cleanup() {
    for k in ["ANTHROPIC_API_KEY", "RUSETECT_AI_ROUTES", "RUSETECT_ANALYST_KEYS"] {
        std::env::remove_var(k);
    }
}

struct RedisServer(std::process::Child, String);

impl RedisServer {
    fn start() -> Option<RedisServer> {
        let port = std::net::TcpListener::bind("127.0.0.1:0").ok()?.local_addr().ok()?.port();
        let child = Command::new("redis-server").args(["--port", &port.to_string(), "--save", "", "--appendonly", "no"])
            .stdout(Stdio::null()).spawn().map_err(|_| eprintln!("redis-server not installed: skipping")).ok()?;
        let s = RedisServer(child, format!("redis://127.0.0.1:{port}/0"));
        for _ in 0..100 {
            if redis::Client::open(s.1.as_str()).ok().and_then(|c| c.get_connection().ok()).is_some() {
                return Some(s);
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        None
    }
}

impl Drop for RedisServer {
    fn drop(&mut self) {
        let _ = self.0.kill();
    }
}
