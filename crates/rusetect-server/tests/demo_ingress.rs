//! Threat T-02 (demo mode accepts real-data ingress): a demo deployment (`RUSETECT_DEMO=1`) publishes everything it holds, so it refuses real-data ingress,
//! the signed payment webhook and the batch upload, with `403` and a stable code. Without the flag both work as before, and the demo's own seeded replay and interactive scoring keep working with it. One test:
//! the flag is a process environment variable, so the steps must not run in parallel.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use hmac::{Hmac, Mac};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

const SECRET: &str = "test-webhook-secret-0123456789";

async fn call(app: &axum::Router, method: &str, path: &str, body: Value, headers: &[(&str, String)]) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(path).header("content-type", "application/json");
    for (k, v) in headers {
        b = b.header(*k, v);
    }
    let r = app.clone().oneshot(b.body(Body::from(body.to_string())).unwrap()).await.unwrap();
    let st = r.status();
    (st, serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap_or(Value::Null))
}

/// POST a correctly signed payment event.
async fn webhook(app: &axum::Router, id: &str) -> (StatusCode, Value) {
    let body = json!({"event_id": id, "timestamp": "2022-09-09 10:00", "from_bank": "070", "from_account": "T02A", "to_bank": "011",
                      "to_account": "T02B", "amount_paid": 9000, "payment_format": "ACH"});
    let ts = chrono::Utc::now().timestamp();
    let mut m = Hmac::<sha2::Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
    m.update(format!("{ts}.{body}").as_bytes());
    let sig = format!("v1={}", hex::encode(m.finalize().into_bytes()));
    call(app, "POST", "/api/v2/events/payment", body, &[("x-rusetect-timestamp", ts.to_string()), ("x-rusetect-signature", sig)]).await
}

/// A Redis server of this test's own, or None when redis-server is not installed.
fn redis_server() -> Option<(std::process::Child, String)> {
    let port = std::net::TcpListener::bind("127.0.0.1:0").ok()?.local_addr().ok()?.port();
    let child = std::process::Command::new("redis-server").args(["--port", &port.to_string(), "--save", "", "--appendonly", "no"])
        .stdout(std::process::Stdio::null()).spawn().ok()?;
    let url = format!("redis://127.0.0.1:{port}/0");
    let up = || redis::Client::open(url.as_str()).is_ok_and(|c| c.get_connection().is_ok());
    while !up() {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    Some((child, url))
}

fn refused(r: &(StatusCode, Value)) -> bool {
    r.0 == StatusCode::FORBIDDEN && r.1["detail"]["code"] == rusetect_server::DEMO_INGRESS_REFUSED
}

#[tokio::test]
async fn demo_mode_refuses_real_ingress_and_keeps_demo_data() {
    std::env::set_var("RUSETECT_RATE_LIMIT", "1000000");
    std::env::set_var("RUSETECT_WEBHOOK_SECRET", SECRET);
    std::env::remove_var("RUSETECT_DEMO");
    let app = rusetect_server::build_app(rusetect_server::new_shared());

    // demo mode first: the demo reset answers 409 once a live decision is in the ledger
    std::env::set_var("RUSETECT_DEMO", "1");
    // refused before anything else: a signed event, an unsigned one, and with no webhook secret (not the 503)
    let r = webhook(&app, "t02-during").await;
    assert!(refused(&r), "{r:?}");
    assert!(refused(&call(&app, "POST", "/api/v2/events/payment", json!({}), &[]).await));
    std::env::remove_var("RUSETECT_WEBHOOK_SECRET");
    assert!(refused(&webhook(&app, "t02-nosecret").await));
    std::env::set_var("RUSETECT_WEBHOOK_SECRET", SECRET);
    // the mule fixture (victims pay a mule that forwards 98% to a collector a minute later): scored, it opens a ring case,
    // as the end of the test shows without the flag
    let f: Value = serde_json::from_str(&std::fs::read_to_string(rusetect::paths::repo_root().join("fixtures/mule_replay.json")).unwrap()).unwrap();
    let (mule, coll) = (&f["mule"], &f["collector"]);
    let gap = f["gap_minutes"].as_i64().unwrap();
    let at = |t: i64| format!("2022-09-11 {:02}:{:02}", 10 + t / 60, t % 60);
    let batch = Value::Array(f["deposits_inr"].as_array().unwrap().iter().enumerate().flat_map(|(i, amt)| {
        let (amt, t) = (amt.as_f64().unwrap(), i as i64 * gap);
        [json!({"timestamp": at(t), "from_bank": format!("01{:02}", i + 1), "from_account": format!("V{:02}", i + 1),
                "to_bank": mule["bank"], "to_account": mule["account"], "amount_paid": amt, "payment_format": "ACH"}),
         json!({"timestamp": at(t + 1), "from_bank": mule["bank"], "from_account": mule["account"], "to_bank": coll["bank"],
                "to_account": coll["account"], "amount_paid": amt * f["forward_share"].as_f64().unwrap(), "payment_format": "ACH"})]
    }).collect());
    let cases = || async { call(&app, "GET", "/api/v2/cases?limit=500", Value::Null, &[]).await.1 };
    let before = cases().await;
    let r = call(&app, "POST", "/api/v2/payments/batch", batch.clone(), &[]).await;
    assert_eq!(cases().await, before, "a refused batch stores nothing");
    assert!(refused(&r), "{r:?}");
    // nothing reached the live store
    let live = call(&app, "GET", "/api/v2/live", Value::Null, &[]).await.1;
    assert!(!live.to_string().contains("t02-during"), "{live}");
    // with a Redis store the demo's audit entries stay in this process all the same
    if let Some((mut server, url)) = redis_server() {
        let shared = rusetect_server::new_shared();
        shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(&url, "demo:").unwrap();
        let demo = rusetect_server::build_app(shared.clone());
        shared.state.lock().unwrap().desk.append(json!({"type": "note", "alert_id": "A1"}));
        let log = call(&demo, "GET", "/api/v2/audit", Value::Null, &[]).await.1;
        assert_eq!((&log["total"], &log["chain_valid"], &log["chain_signed"]), (&json!(1), &json!(true), &json!(false)), "{log}");
        assert_eq!(call(&demo, "GET", "/api/health", Value::Null, &[]).await.1["audit"], json!({"stored": false, "unsaved": 0}));
        let keys: Vec<String> = redis::cmd("KEYS").arg("*audit*").query(&mut redis::Client::open(url).unwrap().get_connection().unwrap()).unwrap();
        server.kill().unwrap();
        assert!(keys.is_empty(), "{keys:?}");
    }

    // the demo publishes its supervisor key, so the AI configuration cannot be changed
    let r = call(&app, "PUT", "/api/v2/ai/config", json!({"revision": 0, "routes": {}}), &[("x-analyst-key", "demo-supervisor".into()), ("x-nonce", "t02-ai-config".into())]).await;
    assert_eq!((r.0, &r.1["detail"]["code"]), (StatusCode::FORBIDDEN, &json!("demo_route_refused")), "{r:?}");

    // demo seeding and the synthetic replay still work
    assert_eq!(call(&app, "POST", "/api/v2/demo/reset", json!({}), &[]).await.0, StatusCode::OK);
    let (st, next) = call(&app, "POST", "/api/v2/demo/next?n=50", json!({}), &[]).await;
    assert_eq!(st, StatusCode::OK, "{next}");
    // and so does interactive scoring of what a visitor types
    let pay = json!({"timestamp": "2022-09-09 10:05", "from_bank": "070", "from_account": "T02C", "to_bank": "011", "to_account": "T02D",
                     "amount_paid": 120, "payment_format": "ACH"});
    assert_eq!(call(&app, "POST", "/api/v2/payment", pay, &[]).await.0, StatusCode::OK);

    // outside demo mode the webhook is unchanged, and the same batch is stored: it opens the ring case
    std::env::remove_var("RUSETECT_DEMO");
    assert_eq!(webhook(&app, "t02-after").await.0, StatusCode::OK, "only the flag switches the refusal");
    let before = cases().await;
    let (st, b) = call(&app, "POST", "/api/v2/payments/batch", batch.clone(), &[]).await;
    assert_eq!((st, b["scored"].as_u64()), (StatusCode::OK, Some(batch.as_array().unwrap().len() as u64)), "{b}");
    let after = cases().await;
    assert_ne!(after, before, "the same batch, accepted, opens a case: {b}");
    assert!(after.to_string().contains(&format!("{}_{}", coll["bank"].as_str().unwrap(), coll["account"].as_str().unwrap())), "{after}");
}
