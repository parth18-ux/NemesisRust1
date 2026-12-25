//! Replay protection and request limits over several instances, and costly jobs that leave room for other requests (S-04).
//! The Redis tests are skipped when redis-server is not installed.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use hmac::{Hmac, Mac};
use http_body_util::BodyExt;
use rusetect::security::RateLimiter;
use rusetect_server::{live::Live, AppRef, AppState, Shared};
use serde_json::{json, Value};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tower::ServiceExt;

const SECRET: &str = "test-webhook-secret-0123456789";

/// One instance, on the Redis of `url` when given, that lets a client make `limit` requests in a window.
fn instance(url: Option<&str>, px: &str, limit: usize) -> (axum::Router, AppRef) {
    std::env::set_var("RUSETECT_WEBHOOK_SECRET", SECRET);
    std::env::set_var("RUSETECT_TRUST_PROXY", "1"); // X-Forwarded-For names the client
    let mut state = AppState::load();
    if let Some(url) = url {
        state.live = Live::redis(url, px).unwrap();
    }
    let shared = Shared::new(state);
    for r in [&shared.rate, &shared.webhook_rate] {
        *r.lock().unwrap() = RateLimiter::new(limit, 10.0);
    }
    let shared = Arc::new(shared);
    (rusetect_server::build_app(shared.clone()), shared)
}

struct Answer {
    status: StatusCode,
    body: Value,
    retry_after: bool,
    seconds: f64,
}

async fn call(app: &axum::Router, method: &str, path: &str, body: Value, headers: &[(&str, &str)]) -> Answer {
    let mut req = Request::builder().method(method).uri(path).header("content-type", "application/json");
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let t = Instant::now();
    let r = app.clone().oneshot(req.body(Body::from(if body.is_null() { String::new() } else { body.to_string() })).unwrap()).await.unwrap();
    let (status, retry_after) = (r.status(), r.headers().contains_key("retry-after"));
    let b = r.into_body().collect().await.unwrap().to_bytes();
    Answer { status, body: serde_json::from_slice(&b).unwrap_or(Value::Null), retry_after, seconds: t.elapsed().as_secs_f64() }
}

async fn get(app: &axum::Router, path: &str, client: &str) -> Answer {
    call(app, "GET", path, Value::Null, &[("x-forwarded-for", client)]).await
}

fn pay(i: usize, from: &str, to: &str, amount: f64) -> Value {
    json!({"timestamp": format!("2022-09-09 {:02}:{:02}", 1 + i / 60 % 20, i % 60), "from_bank": "070", "from_account": from, "to_bank": "011", "to_account": to,
           "amount_paid": amount, "payment_currency": "US Dollar", "payment_format": "ACH"})
}

/// A signed payment event from `client`.
async fn webhook(app: &axum::Router, id: &str, client: &str) -> Answer {
    let mut e = pay(0, id, "WH1", 90.0);
    e["event_id"] = json!(id);
    let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs().to_string();
    let mut m = Hmac::<sha2::Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
    m.update(format!("{ts}.{e}").as_bytes());
    let sig = format!("v1={}", hex::encode(m.finalize().into_bytes()));
    call(app, "POST", "/api/v2/events/payment", e, &[("x-rusetect-timestamp", &ts), ("x-rusetect-signature", &sig), ("x-forwarded-for", client)]).await
}

/// Open an investigation on an alert that does not exist: a fresh nonce gets past its check to the 404.
async fn act(app: &axum::Router, key: &str, nonce: &str) -> Answer {
    call(app, "POST", "/api/v2/investigations", json!({"title": "t", "alert_ids": ["none"]}), &[("x-analyst-key", key), ("x-nonce", nonce)]).await
}

struct Redis(Child, String);

impl Drop for Redis {
    fn drop(&mut self) {
        let _ = self.0.kill();
    }
}

impl Redis {
    fn start() -> Option<Redis> {
        let port = std::net::TcpListener::bind("127.0.0.1:0").ok()?.local_addr().ok()?.port();
        let child = Command::new("redis-server").args(["--port", &port.to_string(), "--save", "", "--appendonly", "no"])
            .stdout(Stdio::null()).spawn().map_err(|_| eprintln!("redis-server not installed: skipping")).ok()?;
        let r = Redis(child, format!("redis://127.0.0.1:{port}/0"));
        (0..100).any(|_| {
            std::thread::sleep(Duration::from_millis(50));
            redis::Client::open(r.1.as_str()).unwrap().get_connection().is_ok()
        }).then_some(r)
    }

    /// (key, seconds to live) of every key that matches.
    fn keys(&self, pattern: &str) -> Vec<(String, i64)> {
        let mut con = redis::Client::open(self.1.as_str()).unwrap().get_connection().unwrap();
        let keys: Vec<String> = redis::cmd("KEYS").arg(pattern).query(&mut con).unwrap();
        keys.into_iter().map(|k| (k.clone(), redis::cmd("TTL").arg(&k).query(&mut con).unwrap())).collect()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_nonce_is_good_once_over_all_instances() {
    let Some(r) = Redis::start() else { return };
    let ((a, _), (b, _)) = (instance(Some(&r.1), "n:", 1_000), instance(Some(&r.1), "n:", 1_000));
    assert_eq!(act(&a, "demo-analyst-1", "captured-nonce").await.status, StatusCode::NOT_FOUND, "fresh: the action runs");
    let replay = act(&b, "demo-analyst-1", "captured-nonce").await;
    assert_eq!((replay.status, &replay.body["detail"]), (StatusCode::CONFLICT, &json!("X-Nonce missing or already used")));
    assert_eq!(act(&b, "demo-analyst-2", "captured-nonce").await.status, StatusCode::NOT_FOUND, "another analyst's nonce is another one");
    assert_eq!(act(&b, "demo-analyst-1", "short").await.status, StatusCode::CONFLICT);
    // an async route goes through the same check: the replay is refused, a fresh nonce gets past it
    let report = |app: axum::Router, nonce: &'static str| async move {
        call(&app, "POST", "/api/v2/ai/reports", json!({}), &[("x-analyst-key", "demo-analyst-1"), ("x-nonce", nonce)]).await.status
    };
    assert_eq!((report(a.clone(), "captured-nonce").await, report(a.clone(), "another-nonce").await), (StatusCode::CONFLICT, StatusCode::UNPROCESSABLE_ENTITY));
    // at the same moment on both
    let all: Vec<_> = (0..20).map(|i| { let app = if i % 2 == 0 { a.clone() } else { b.clone() }; tokio::spawn(async move { act(&app, "demo-analyst-1", "raced-nonce").await.status }) }).collect();
    let mut passed = 0;
    for t in all {
        passed += (t.await.unwrap() != StatusCode::CONFLICT) as usize;
    }
    assert_eq!(passed, 1);
    let keys = r.keys("n:nonce:*");
    assert_eq!(keys.len(), 4);
    assert!(keys.iter().all(|(k, ttl)| !k.contains("nonce-") && !k.contains("-nonce") && !k.contains("analyst") && (1..=600).contains(ttl)), "{keys:?}");
}

#[tokio::test]
async fn a_client_has_one_limit_over_all_instances() {
    let Some(r) = Redis::start() else { return };
    let ((a, _), (b, sb)) = (instance(Some(&r.1), "l:", 3), instance(Some(&r.1), "l:", 3));
    let from = "203.0.113.7";
    assert_eq!(get(&a, "/api/health", from).await.status, StatusCode::OK, "counted by its instance only");
    for app in [&a, &a, &b] {
        assert_eq!(get(app, "/api/v2/stats", from).await.status, StatusCode::OK);
    }
    assert_eq!(get(&b, "/api/v2/stats", from).await.status, StatusCode::TOO_MANY_REQUESTS, "b saw one request, all instances three");
    assert_eq!(get(&b, "/api/v2/stats", "203.0.113.8").await.status, StatusCode::OK, "another client");
    let keys = r.keys("l:rate:*");
    assert!(keys.len() == 2 && keys.iter().all(|(k, ttl)| !k.contains("203.0") && (0..=10).contains(ttl)), "{keys:?}");
    // the webhook: an allowance of its own, not counted in Redis, and limited for a sender without a signature too
    assert_eq!(webhook(&b, "own-1", from).await.status, StatusCode::OK);
    assert_eq!(r.keys("l:rate:*").len(), 2);
    let junk = |app: axum::Router, from: String| async move { call(&app, "POST", "/api/v2/events/payment", json!({}), &[("x-forwarded-for", &from)]).await.status };
    for i in 0..3 {
        assert_eq!(junk(b.clone(), format!("2001:db8:1:1::{i}")).await, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(junk(b.clone(), "2001:db8:1:1::3".into()).await, StatusCode::TOO_MANY_REQUESTS, "one IPv6 /64 is one client");
    assert_eq!(junk(b.clone(), "2001:db8:1:2::3".into()).await, StatusCode::UNAUTHORIZED);
    // a batch counts by its size: it passes while there is room and leaves none
    *sb.rate.lock().unwrap() = RateLimiter::new(5, 10.0);
    let batch: Vec<Value> = (0..500).map(|i| pay(i, &format!("LB{i}"), "LBX", 10.0)).collect();
    let first = call(&b, "POST", "/api/v2/payments/batch", json!(batch), &[("x-forwarded-for", "203.0.113.10")]).await;
    assert_eq!((first.status, get(&b, "/api/v2/stats", "203.0.113.10").await.status), (StatusCode::OK, StatusCode::TOO_MANY_REQUESTS));
    assert_eq!(get(&a, "/api/v2/stats", "203.0.113.10").await.status, StatusCode::TOO_MANY_REQUESTS, "on the other instance too");
}

/// A Redis that accepts connections and never answers: actions are refused in a limited time, reads and the webhook's own
/// checks go on, and one request at most waits for the shared count.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_hung_redis_refuses_actions_and_does_not_slow_the_rest() {
    let hung = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("redis://{}/0", hung.local_addr().unwrap());
    std::thread::spawn(move || hung.incoming().collect::<Vec<_>>());
    let (app, shared) = instance(Some(&url), "h:", 7);
    let junk = call(&app, "POST", "/api/v2/events/payment", json!({}), &[]).await;
    assert!(junk.status == StatusCode::UNAUTHORIZED && junk.seconds < 1.0, "{} {}", junk.status, junk.seconds);
    let refused = act(&app, "demo-analyst-1", "nonce-hung-1").await;
    assert_eq!((refused.status, refused.retry_after), (StatusCode::SERVICE_UNAVAILABLE, true), "{}", refused.body);
    assert!(refused.seconds < 3.0, "{}", refused.seconds);
    assert_eq!(shared.state.lock().unwrap().cases.len(), 0);
    for _ in 0..5 {
        let read = get(&app, "/api/v2/stats", "?").await;
        assert!(read.status == StatusCode::OK && read.seconds < 1.0, "{} {}", read.status, read.seconds);
    }
    assert_eq!(shared.state.lock().unwrap().live.store_json()["reachable"], Value::Null, "too slow for the short limits is not down");
    // the instance's own count goes on
    let statuses = [get(&app, "/api/v2/stats", "?").await.status, get(&app, "/api/v2/stats", "?").await.status];
    assert_eq!(statuses, [StatusCode::OK, StatusCode::TOO_MANY_REQUESTS]);
}

/// Memory mode: a nonce is remembered here, and when no more fit the action is refused, not let through unchecked.
#[tokio::test]
async fn without_redis_nonces_stay_in_the_process_and_are_never_forgotten_early() {
    let (app, shared) = instance(None, "", 1_000);
    assert_eq!(act(&app, "demo-analyst-1", "nonce-mem-1").await.status, StatusCode::NOT_FOUND);
    assert_eq!(act(&app, "demo-analyst-1", "nonce-mem-1").await.status, StatusCode::CONFLICT);
    {
        let nonces = &mut shared.state.lock().unwrap().nonces;
        (0..rusetect::security::MAX_NONCES).for_each(|i| { nonces.use_nonce(Some(&format!("filler-{i:07}"))); });
    }
    let full = act(&app, "demo-analyst-1", "nonce-mem-2").await;
    assert_eq!((full.status, full.retry_after), (StatusCode::SERVICE_UNAVAILABLE, true), "{}", full.body);
}

/// `n` payments in time order: background traffic and an account that collects from many and passes the money on.
fn payments(n: usize) -> Vec<Value> {
    (0..n).map(|i| match i % 5 {
        0 => pay(i / 2, &format!("PAYER{i}"), "COLLECTOR", 9_000.0 + i as f64),
        1 => pay(i / 2, "COLLECTOR", &format!("OUT{}", i % 7), 8_900.0),
        _ => pay(i / 2, &format!("A{}", i * 7919 % 400), &format!("B{}", i * 31 % 300), 10.0 + (i * 37 % 900) as f64),
    }).collect()
}

/// A batch that lets other requests in every few payments gives the answer that its payments give one by one.
#[tokio::test]
async fn a_batch_answers_as_its_payments_do_one_by_one() {
    let ((one, _), (all, _)) = (instance(None, "", 1_000_000), instance(None, "", 1_000_000));
    let pays = payments(1_200);
    let mut single = vec![];
    for p in &pays {
        let r = call(&one, "POST", "/api/v2/payment", p.clone(), &[]).await;
        assert_eq!(r.status, StatusCode::OK, "{}", r.body);
        single.push(r.body);
    }
    let mut flagged: Vec<Value> = single.iter().enumerate().filter(|(_, r)| r["band"] != "safe")
        .map(|(i, r)| json!({"i": i, "risk": r["risk"], "decision": r["decision"], "case_id": r["case_id"], "reasons": r["reasons"]})).collect();
    flagged.sort_by(|a, b| b["risk"].as_f64().partial_cmp(&a["risk"].as_f64()).unwrap());
    flagged.truncate(500);
    assert!(flagged.len() > 20, "the test needs flagged payments: {}", flagged.len());
    let layer = |l: &str| single.iter().filter(|r| r["layer_exit"] == l).count();
    let cases = call(&one, "GET", "/api/v2/cases?limit=20", Value::Null, &[]).await.body;
    let batch = call(&all, "POST", "/api/v2/payments/batch", json!(pays), &[]).await;
    assert_eq!(batch.status, StatusCode::OK, "{}", batch.body);
    let want = json!({"scored": pays.len(), "layer_exit": {"L1": layer("L1"), "L2": layer("L2")}, "flagged": flagged, "cases": cases});
    assert!(batch.body == want, "the batch answers {}\nits payments {want}", batch.body);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_webhook_is_answered_while_a_batch_runs() {
    let (app, _) = instance(None, "", 1_000_000);
    let batch = tokio::spawn({
        let app = app.clone();
        async move { call(&app, "POST", "/api/v2/payments/batch", json!(payments(4_000)), &[]).await }
    });
    while get(&app, "/api/v2/stats", "?").await.body["payments_seen"] == 0 {
        assert!(!batch.is_finished(), "the batch ended before anything else was answered");
    }
    let mut answered = 0;
    while !batch.is_finished() {
        let r = webhook(&app, &format!("during-{answered}"), "?").await;
        assert_eq!(r.status, StatusCode::OK, "{}", r.body);
        answered += 1;
    }
    let batch = batch.await.unwrap();
    assert_eq!((batch.status, &batch.body["scored"]), (StatusCode::OK, &json!(4_000)));
    assert!(answered > 10, "{answered} events answered during a batch of {} s", batch.seconds);
}

/// The demo replay lets other requests in too, and a reset waits for it instead of landing in its middle.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_demo_reset_waits_for_a_running_replay() {
    let (app, _) = instance(None, "", 1_000_000);
    let warm = call(&app, "POST", "/api/v2/demo/reset", Value::Null, &[]).await.body["history_ingested"].as_u64().unwrap();
    let replay = tokio::spawn({
        let app = app.clone();
        async move { call(&app, "POST", "/api/v2/demo/next?n=10000", Value::Null, &[]).await.body }
    });
    while get(&app, "/api/v2/stats", "?").await.body["payments_seen"] == warm {
        assert!(!replay.is_finished(), "the replay ended before anything else was answered");
    }
    let reset = call(&app, "POST", "/api/v2/demo/reset", Value::Null, &[]).await;
    assert_eq!(reset.status, StatusCode::OK, "{}", reset.body);
    assert_eq!(replay.await.unwrap()["position"], 10_000, "the replay ended before the reset");
    assert_eq!(get(&app, "/api/v2/stats", "?").await.body["payments_seen"], warm, "nothing of the replay after the reset");
}
